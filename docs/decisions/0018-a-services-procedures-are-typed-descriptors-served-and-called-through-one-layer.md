# 0018 — A service's procedures are typed descriptors, served and called through one layer in each runtime

- **Status**: accepted
- **Scope**: every runtime's public surface, the Rust side's core among them: a procedure's kind,
  checked by each router as it is declared; a side's services, typed by its side; the payload codecs
  made public; the admission vocabulary; the failure catalogue; the typed descriptors, and their
  validator; the service layer that serves and calls them; the notify filter's argument; a
  notification asked for again at another window; a call's one form; the helpers that name the
  connections a notification or a command goes to; what a resolver is given, the application's
  dependencies and what its service sends; the C# side's server
  and client interfaces, and its routers' `Notify`; the TypeScript side's `./service` entry; the
  constant of the contract with generated code. Spec section 16, whose 16.10 holds the reason
  `against its kind` and whose 16.11 says what each way of declaring takes, with
  `spec/identities.json`, its schema and its generator; the support matrix's rows of the layer;
  [0003](0003-one-word-one-meaning.md)'s sentence on _kind_ and _type_. The `proto` encoding,
  section 17.9, its file and its rows, is
  [0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md)'s; the check of a
  `proto` payload's records before its library reads them, its levelings and protobuf's conformance
  suite are
  [0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md)'s;
  what a request's rules are, the violations and their detail, and the validators beadc generates,
  [0035](0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md)'s;
  what an output's `server`, `client` and `gateway` select, and the procedures a server's transport
  takes,
  [0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)'s

## Context

The builder, beadc
([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)),
generates, from a `.proto` or a blueprint, data and types for each service: its procedures as typed
descriptors, its failures, a server class where only resolvers are written, and a client class that
matches it. It keeps behaviour once in each runtime, in a generic layer the generated classes are
thin shells over, as Connect-ES's `createClient(Service, transport)` types a client from a
descriptor. That layer needs eight things of each runtime, the same on every side:

- **A procedure that says how it is called.** A procedure's ids, name, revision, limit and
  deprecation (`IProcedure`, `router/types.ts`; `Procedure`, `Bead.Core/Router/RouterTypes.cs`)
  refuse neither a command's requester made for a request nor a subscription asked of a procedure
  that never notifies. Bead says what a call is by the router's side: "a client's router makes
  requests and answers commands, a server's the reverse" (`spec/debugging.md` 8.2), as the metrics
  registry types it; each of the service manager's makers belongs to one side, refused on the other
  as it is made, so the type it gives the trace is its router's side's, and both routers declare a
  requester alike; a client and a server give it typed by their side.
- **The codecs of section 17, public.** Generated code binds each payload to a codec by name, and
  makes a protobuf message's of its stock library's functions;
  [0016](0016-a-json-payload-has-one-form-whichever-side-writes-it.md) puts the codecs in the
  runtimes and leaves their names to this record. What a `proto` payload is, read through them, is
  [0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md)'s.
- **Admission by name.** An admission written as a function and a refusal is code at each resolver;
  generated code writes none, and needs names for none, a session, and a hook given by name.
- **A failure catalogue.** A bare code, `{ code: 7, detail }`, narrows nothing: a resolver may
  answer a code its procedure does not list. And a failure received is told an application's or a
  protocol's alike on every side.
- **A notify filter of one argument.** A filter of two, `(connectionHandle, identifier)`, that comes
  to need the call's server or its session's data can only take a third parameter, a change of
  every filter written.
- **A window refused when it differs.** The window is a dependency, not a part of the procedure: a
  notification asked for again at another window, given the first one, would keep its window in
  silence.
- **A server's interface on the C# side.** Where code needs a server, it needs one type that holds
  a router, services, sessions and `RequireSession`, and the relay's admissions, `RequireCredential`
  and `ShareLegBSession`, whichever transport serves it, as the TypeScript side's `IServer` does.
- **One shape of a router's `notify`.** The TypeScript `IRouterLike.notify` takes `Uint8Array` or
  `Error`, the reason a value did not write in its payload's place, and the C# router takes the
  same union, as [0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md) maps a union
  onto overloads, a record of more than two members a record of `init` properties.

Probed on 2026-10-05: a C# failure class given as a descriptor's type argument is
inferred in `On`'s lambda, and a failure of another procedure, another service's descriptor, a
result of another type and a subscription from a plain request's callback each fail to compile.

### The options weighed

Each item of the builder's round, in its order.

**1. A procedure's kind.**

- A third value of the trace's `type`, `notification`: a request to a procedure that notifies may
  open no subscription (spec 11.2), and the trace and the metrics count the subscribing call as a
  `request` (`spec/debugging.md` 4.1, 8.2).
- On the service layer's descriptors alone, `IProcedure` untouched: a hand-written procedure is never
  checked.
- Two optional members, `type` (`request`, `command`) and `notifies` (a boolean): three states each,
  nine together, one of them, a command that notifies, refused at run time; and the word `type`,
  which the trace gives a step, not a procedure: its `type` takes `notification`
  (`spec/debugging.md` 4.1; `DebugType` on every side), and a notification sent for a procedure of
  type `request` is traced `notification`.
- **One optional member, `procedureKind`: `request`, `notifies` or `command`. Chosen**, the user's
  choice: it mirrors the builder's `oneof procedure_kind { Notifies notifies; Command command; }`,
  whose local name protobuf-es reads `procedureKind`, word for word, chosen there because it makes a
  command that notifies impossible to write, plus the value an unset `oneof` means, a plain request,
  since on a hand-written procedure an absent member checks nothing. No state needs a refusal, and
  the word is the options' own; the blueprint takes it too. It is neither a _call_, a request and its
  answer ([0003](0003-one-word-one-meaning.md)), nor a member a function has, since the runtime
  merges a procedure into the callable it hands out; and it is never its envelopes' kind, every call
  opening with a `REQUEST`, a command's too.

Where it is checked:

- **The service manager, by the accessor's name**: `getRequest` on a server's manager, for a
  procedure of kind `request`, passes, yet its call goes to a client, and the registry counts it a
  command. The accessor does not say the side; the router does.
- **Each router, at its declaration, and the manager, as it makes. Chosen.** A router knows its
  side, and whether a resolver notifies before it registers it:
  `typeof resolver.notify === 'function'`, `resolver is INotificationResolver`. A notification is
  registered on a client's router alone. The ways are `spec/identities.json`'s own, six of them:
  `client-resolver`, `server-resolver`, `server-notification-resolver`, `client-requester`,
  `server-requester`, `client-notification`. A resolver that notifies is a way of its own, since a
  server's router takes another kind of it than of a plain one. The router checks by the way it is
  declared, for a router called directly. The manager checks its maker's side first, since the
  router alone cannot refuse a request resolver on a client's router, which is a `client-resolver`
  the router takes; it then checks the same way's three reasons, as 0017's paragraph "The service
  manager checks first where it refuses first" orders them.

**How a side's types say it.**

- **One manager, the refusal as made alone**: no name and no break, the refusal holding its twins on
  every side. But the facades are where nearly every application meets the manager, and a framework
  that calls both ways holds the sides apart by type — ASP.NET Core SignalR's `Hub` on the server,
  its `HubConnection` on the client — vscode-jsonrpc's `MessageConnection` aside, whose one
  implementation fills both of JSON-RPC 2.0's roles, which 16.11 answers. Bead's own layers already
  split by side: `RouterClient` and `RouterServer`, `RequestSerializerClient` and
  `RequestSerializerServer`, `ServiceClient` and `ServiceServer`.
- **The side as a type parameter**, `IServiceManager<Handle, Side>` as a conditional type: nothing
  gives one, since the facade is `IClient`, always a client's, and the routers' types carry no side,
  the fakes' `IRouterLike<string>` naming neither. It would be threaded through all of them for an
  inference nothing needs, and maps onto no C# or Rust name.
- **On the C# side, two sealed classes composing the manager**: no cross-cast, and nothing to
  version but their own members, at six forwarders each and a public constructor per side. That
  constructor takes an `IRouterLike`, since an `IClient` or an `IBeadServer` over a router of its
  own needs one, and so needs a refusal at construction, with its twins on two sides. It is how the
  C# side closes the open row of the matrix, a round of its own, as a wrapper object per side is the
  TypeScript side's.
- **A base interface for the shared members**, `IServiceManagerEvents`: a fourth name on three
  sides, with a Rust trait to match; each type declares its shared members itself, as the Rust
  structs must.
- **On the Rust side, a phantom marker parameter**, `ServiceManager<S: ServiceSide = EitherSide>`,
  with `pub type ServiceManagerClient = ServiceManager<ClientSide>;`, as std's
  `HashMap<K, V, S = RandomState>` defines `new` on its default alone: each maker and shared member
  written once, no forwarder and no doubled doc, `ServiceManager::new()` inferring the untyped
  default. But six public names no other side has a counterpart for — three marker types,
  `ServiceSide`, `MakesRequests`, `MakesCommands`, and a sealing module — each an `own:` row of
  `tools/names.tsv` or an `alone` row against a pin that may only fall; a wrong maker that reads
  E0599 "the method `get_command` exists for reference `&ServiceManager<ClientSide>`, but its trait
  bounds were not satisfied", where the newtype, C# and TypeScript say the member does not exist
  (E0599 "no method named", CS1061, TS2339); diagnostics and rustdoc that name the marker rather
  than the alias; and bounds a newcomer to Rust reads hard.
- **On the Rust side, traits**, `Client::services() -> &impl ServiceManagerClient`: every caller
  imports the trait, the return type is opaque, the trait needs sealing (C-SEALED), and its generic
  methods make it unusable as `dyn`.
- **On the Rust side, the untyped `ServiceManager` dropped**, since `ServiceRouter` is closed: the
  refusal as made would have no Rust twin, and `ServiceRouter`'s variant over a trait, which is
  ahead, needs it.
- **Typed by its side where the types name it. Chosen.** A client's services and a server's are each
  a type of its own, carrying its side's three makers and the events its side emits. The case is
  named by the facade's own type, `IClient` or `IServer`, not by a type parameter, so every side
  gives it a type of its own, the TypeScript side included: `IServiceManagerClient` and
  `IServiceManagerServer`, implemented by the one manager on the TypeScript and C# sides, and
  newtypes over it, built by the crate alone, on the Rust side. The refusal as made stays for a
  manager built over an untyped router, and past the types. A server's type carries `debug` and
  `deprecated` and not `dropped`, which is emitted on a notification's path alone, on every side: a
  server's manager makes no notification, and its listener would hear nothing forever, a quieter
  trap than the maker the refusal as made catches. On the Rust side the newtype's trade is two names
  that map name for name onto the other sides' interfaces, and fifteen forwarders, each one line
  pointing to the manager's member, against a marker parameter's six public names, its diagnostics
  and its bounds (C-NEWTYPE, "Newtypes provide static distinctions"). The names are the layer's and
  its side, as the house names every layer's side ([0003](0003-one-word-one-meaning.md)):
  `ServiceManagerClient`, `I`-prefixed where a side declares an interface, never
  `ClientServiceManager` nor `ClientServices`, which take the facade's prefix.

What each way takes, the procedure's `procedureKind` given:

| Way                            | Takes                 | Refuses                                                                         |
| ------------------------------ | --------------------- | ------------------------------------------------------------------------------- |
| `client-requester`             | `request`, `notifies` | `command`                                                                       |
| `server-requester`             | `command`             | `request`, `notifies`                                                           |
| `server-resolver`              | `request`             | `notifies`: its subscribing calls would be answered and hear nothing; `command` |
| `server-notification-resolver` | `notifies`            | `request`, `command`                                                            |
| `client-resolver`              | `command`             | `request`, `notifies`                                                           |
| `client-notification`          | `notifies`            | `request`, `command`                                                            |

A request to a procedure that notifies, by a `client-requester`, is taken: it opens no subscription
(spec 11.2).

Where it is stated: each router's own, with twin tests; or **a third reason of spec 16.10's table,
`against its kind`, after `out of its range` and `off its form`, with `spec/identities.json` holding
a group of declarations played per way, as [0006](0006-a-rule-has-its-gate.md) asks a rule's gate
and as 0017 pinned there refusals no peer sees. Chosen**, the user's choice: every language takes
the rule from the file, where twin tests would hold the sides that write them alone. Section 16.11
says what each way takes. A side built without the trace and the metrics, which never refuses
`off its form`, still refuses `against its kind`, which needs no name.

_Conformance:_ 16.10, 16.11 and `spec/identities.json`'s `procedureKinds`, six declarations each
played the six ways. _Matrix:_ the feature row "The identity rules" counts the procedure's kind.

**2. The codecs made public.**

The name. A first draft says `Codec<T>`, the builder's sketch `TEXT_CODEC`. But _codec_ names the
envelope's already (`Bead.Core/Envelope/EnvelopeCodec.cs`; the matrix's "The envelope codec and its
refusals"), and what is public here reads and writes a payload. **Chosen: the names 0016 gave them
inside, made public**: `IPayloadCodec`, `PAYLOAD_CODECS.raw`, `.text`, `.json` on the TypeScript
side; `IPayloadCodec<T>` and `PayloadCodecs.Raw`, `.Text`, `.Json` on the C# side. The keys are the
blueprint's `encoding` values; the global `JSON` is never shadowed.

What a `json` value is on the TypeScript side: `unknown` both ways; `JsonValue` both ways; or
**`JsonValue` read and `unknown` written, chosen**. `JsonValue` written is neither sound nor
complete against 17.7: it takes `NaN`, an infinity and a string holding a surrogate alone, which
17.7 refuses, and refuses a value typed by an interface, which 17.7 writes (TS2322 under TypeScript
7.0.2 and the repository's `tsconfig.base.json`) — the very shape the house style writes. The
writer's refusals stay 17.7's, at run time, as `spec/codecs.json` pins them. Read, `JsonValue` says
what a reader hands on, and narrows nothing anybody wrote.

A protobuf message. Four ways:

- The runtime depends on each language's protobuf library, as Connect-ES does (`@connectrpc/connect`
  2.2.0 has `@bufbuild/protobuf` `^2.7.0` for a peer dependency): every user of `raw`, `text` or
  `json` alone carries a library it never calls, and the constrained C side has none to carry.
- An optional module of its own, a `./protobuf` entry with a peer dependency and a C# project
  referencing Google.Protobuf: one more package on each side to version with the stock library's
  releases, and the C# name `Bead.Protobuf` is the builder's options' namespace already.
- A codec per message written whole in the generated file: the template repeats what each language
  does with a codec.
- **The runtime takes two functions and makes the codec; generated code passes its stock library's.
  Chosen**: what gRPC's C# runtime does. `Grpc.Core.Api` 2.84.0 depends on no protobuf library, its
  `Marshallers.Create<T>(Func<T, byte[]> serializer, Func<byte[], T> deserializer)` makes a
  marshaller of two functions, and the code Grpc.Tools 2.84.0 generates passes each message's
  `Parser` to it. One function on each side, `payloadCodecOf` and `PayloadCodecs.Of`.

The codec needs nothing more of the runtime: what does not decode throws its refusal, which the
service manager answers `PAYLOAD_UNDECODABLE`; anything else a decoder throws is the side's own
error, answered `PROCEDURE_FAILED` and reported (spec 9.0, 17.2). The check of a `proto` payload's
records, which reads its library's descriptors, lives in a module of that second kind, `./proto`
with an optional peer dependency and `Bead.Protobuf` referencing Google.Protobuf
([0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md)):
`Bead.Core` references no protobuf library, and a user of `raw`, `text` or `json` alone carries
none. What a `proto` payload is, read through the codec, is
[0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md)'s.

_Conformance:_ none of its own: each side plays `spec/codecs.json` through the codecs it makes
public. _Matrix:_ the feature row "Payloads", which names `payloadCodecOf`'s tests and
`PayloadCodecsTests`.

**3. The admission vocabulary.**

- An `IBeforeRequest`, as the router takes one: a function and a refusal, which generated code would
  build per hook, and whose refusal must be an entry of the router's own table.
- **A rule, `none`, `session` or a hook by name, and a hook as data, `{ admits, detail }`, from which
  the service layer builds the `beforeRequest` once, as the service is offered, its refusal the
  router's own `ACCESS_DENIED` with the hook's detail. Chosen.** `session` is the side's
  `requireSession`, on a server; a command's `session`, on a client, is the same function with its
  router's own `SESSION_REQUIRED`, since a client's router resolves a command's credential to a
  session as a server does: the same rule on both ends of a call, the user's choice over refusing
  `session` to a command.

A hook decides alone, on the call's header and its session, present or not, synchronously
([0010](0010-a-request-presents-a-credential-of-a-scheme.md)). Its refusal is `ACCESS_DENIED`: a
hook's refusal is never `SESSION_REQUIRED`, as the interop's `denied` conversation pins it for a
call in no session. A client side is given no hooks, so a command admitted by a hook is refused as
its resolver is registered there.

**An admission may hold several rules, `allOf`, two at least, each `session` or a hook, each once.**
They are asked in the order written, in one turn, on the session the call resolved to. The first that
refuses answers, with its own code and its own detail; one that throws answers `PROCEDURE_FAILED`; and
no rule after either is asked. The service layer composes the rules into one admission as the service
is offered, so a `beforeRequest` and a relay's `beforeRoute` stay one admission each, and the router
asks one as it asks any. A resolver written by hand composes its own. What a `.proto` writes, and the
rounds the shape met, are
[0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)'s.

_Conformance:_ `denied` and `whoami` pin a hook's refusal and a session's; `guarded` and `barred` pin an
admission of several rules, its order and its first refusal.
_Matrix:_ the feature row "The service layer".

**4. The failure catalogue.**

- Codes as numbers, the list a comment: nothing narrows, and the client tests a code.
- **A catalogue per service, `failuresOf` and `FailureCatalogue`, its names and codes, which makes a
  failure of a name with its detail and tells one received; each procedure narrowed at compile time
  to the names it lists. Chosen**: a peer hears nothing new.

The narrowing takes each language's own means. On the TypeScript side, the failure's name is a
literal type its procedure's descriptor carries; a cast still reaches a code the procedure does not
list, which is sent as written and reported. On the C# side, a failure class per procedure that
lists any, its constructor private and its values its static members, given as the descriptor's type
argument, and `NoFailure`, which has no value, for one that lists none: the class is the procedure's
list, and no value outside it exists to send (CS1503 for another procedure's failure and for one
where none is listed). So the C# side holds no second list of the same failures, and checks nothing
at run time: the difference is a platform row of the matrix, as "A value a side's type cannot hold"
is. A refusal of admission is answered through an overload of its own, `AdmissionFailure` on the C#
side, so the application codes stay narrowed.

`FailureException` has `IsApplication` and `IsProtocol` on the C# side, as `FailureError` has
`isApplication` and `isProtocol` on the TypeScript side: a failure received is told alike.

_Conformance:_ none; an unlisted code is sent as written. _Matrix:_ the feature row "The service
layer"; a platform row, "A failure its procedure does not list, answered".

**5. The typed descriptors.**

- A table of plain procedures and a codec map beside it: a callback's type then comes from two
  places, which a template keeps in step.
- **One object per procedure: its procedure, its admission rule, its failures, and its codecs.
  Chosen**, `requestOf` and `commandOf` on the TypeScript side, as Connect-ES's descriptors are data;
  on the C# side, sealed classes whose type arguments carry the service's tag, the payloads and the
  failure class: `RequestProcedure<TService, TRequest, TResult, TFailure>`, its twin of one more
  argument for a procedure that notifies, and `CommandProcedure<…>`.

The C# descriptor is built by its public constructor, never a static `Of`: the analyzers at
`latest-recommended` refuse a static member on a generic type (CA1000), and 0007 holds them.

_Conformance:_ none. _Matrix:_ the feature row "The service layer".

**6. The service layer.**

- A class per service in each language, written by the generator whole: behaviour in templates, in
  two languages.
- **One generic layer per runtime, which the generated classes are thin shells over. Chosen.**

Its name. The builder's design wrote `createAPIServer`, `ApiServer<TApi, TData>` and their peers.
But 0003 says "No abbreviations. A name is spelled out", and lists the words a standard or a
platform owns, `HTTP`, `id`, `ws`: no standard owns _API_, and no name under `implementations/*/src`
holds one. And the layer serves one service: it takes one service's procedures, and the builder
keeps one class per service, leaving the word for a per-package aggregate. **Chosen, the user's
choice: the word is _service_**: `createServiceServer`, `createServiceClient`,
`ServiceServer<TService>`, `ServiceClient<TService>`, and their peers. A `GreeterServer` is
then the server side of a service, a `ServiceServer<GreeterProcedures>` with the service's name;
the word _server_ is the role, as gRPC-Go's `GreeterServer` is registered on a `grpc.Server`. The
other way: _API_ the service, 0003 gaining it as a word Bead owns, and the aggregate taking another
name.

What the server side does: `on` registers a resolver, or a service's whole set (item 14), before or
after `offer`; one the server refuses after the offer is not kept; `offer` binds every resolver, now and later, to one Bead server, once; `notify`
notifies each procedure's subscribers; `to`, `toEach` and `toOthers` name the connections it goes to,
and `to` gives each command as well (item 12); `proceduresWithoutResolver` lists what no `on`
answered, which the router answers
`PROCEDURE_UNKNOWN` (spec 9.2, step 5). The server side gives a handle of each procedure on every
side, before its offer: the TypeScript side's `notify[name]` and `to(connectionHandle).command[name]`,
the C# side's `NotifierOf(procedure, recipients)` and `CommandOf(procedure, connectionHandle)`, the
Rust side's `notifier_of(&descriptor)` and `command_of(&descriptor)`. Each refuses a procedure its
service does not hold, on the C# and Rust sides a descriptor that is not the same one, as `on` does;
a command refuses its call before the offer, and a notifier sends nothing and resolves until then. A
notifier's type is the TypeScript side's `INotifier`, the C# side's delegate
`Notifier<TNotification>` and the Rust side's `Notifier`; a command's is `ICommand`, the delegate
`Command<TRequest, TResponse>` and `Command`. A C# client's requesters are the delegate
`Request<TRequest, TResponse>`: a `Func` cannot say that its options are optional. What the client
side does: a requester of each procedure its server answers and a notification of each that
notifies, made as the client side is built, at the windows its caller gives, unpaced by default
([0002](0002-a-subscription-goes-at-its-clients-pace.md)); and `on`, for the commands it answers.
Each requester and resolver is declared once
([0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)).

A service's server has no session type. It is offered on a server of any sessions, since all it
reads of one is its router, its services and `requireSession`. A type parameter for the sessions
would go through every resolver, for a member the layer never reads.

How a call is made:

- Two calls, the first taking the payload and giving a function of the options: the first one's
  result has no use but its second call, and a caller who forgets the second sends nothing.
- **One call, the payload and then its options, optional. Chosen**: `sayHello(payload, options?)`,
  `countDown(payload, callback, options?)`. It is the form the Rust side has.

_Conformance:_ none; every peer-visible behaviour of the layer is a conversation already: a hook's
refusal (`denied`), a procedure without a resolver (`PROCEDURE_UNKNOWN`), a payload that does not
decode (`PAYLOAD_UNDECODABLE`). _Matrix:_ the feature row "The service layer".

**7. The notify filter's argument.**

- Two arguments, a third the day a filter needs the call's server: a change of every filter
  written.
- One argument at the options, two at the router: two shapes of one filter.
- One argument with the identifier of the session alone: a filter by role then asks the application
  to keep each session's data a second time, by its identifier.
- **One argument everywhere, `ISubscriber` and `Subscriber`: the subscription's connection and the
  session holding it, none for a subscription in no session. Chosen**, so that a filter reads what a
  resolver reads of its call's session, its data, its end and its identifier, and so that a server
  joins the object later without breaking a filter. `ISubscriber` is generic over the handle, in the
  shared types.

The session is read as the notification goes, so its data may differ from what the call that
subscribed ran with. [0010](0010-a-request-presents-a-credential-of-a-scheme.md) says which
credential gives it (spec 13.10).

On the C# side, `Subscriber` is a `readonly record struct` of `init` properties, with no positional
parameters, as `NotifyOptions` is a record of `init` properties. A positional record would break, at
the day a member joins it, every filter that deconstructs it (CS8129, CS8130), matches it by
position (CS8129) or constructs one (CS7036); with `init` properties, the same filters compile once
a third member joins.

The C# router's `Notify` takes the same filter: `NotifyRequest` is a sealed record of `init`
properties, `Procedure`, `Filter` and `Key`, and `IRouterLike.Notify` two overloads, one of a
payload and one of the reason a value did not write, the TypeScript union's two arms as 0007 maps a
union, and the Rust router's `notify` takes a `Result`, so every side hands an unwritten
notification to its router alike.

_Conformance:_ `spec/conversations.json`, by the interop service's `tick`, which notifies the
sessions that name a role. _Matrix:_ the feature rows "A credential's session" and "The service
layer".

**8. A notification asked for again at another window.**

- Kept in silence: a second caller's window is dropped.
- **Refused, as another name, revision, deprecation or limit is (0017's table). Chosen.** Unpaced and
  paced are two windows: none against 1 is refused too. It is the service manager's one reason of its
  own, which 0017's paragraph names already: the window joins "asked for again otherwise".

_Conformance:_ none; a window asked for goes on the wire as PACED. _Matrix:_ none.

**9. A server's and a client's interfaces on the C# side, and the TypeScript side's entry.**

- **A server's interface and `IClient`, implemented by composition (0007). Chosen.** The server's
  holds what the TypeScript side's `IServer` holds: its transport, router, services and sessions,
  `RequireSession`, `RequireCredential` and `ShareLegBSession`, its gauges and its health, and its
  disposal. The sessions alone have a type, so they are a member of `IBeadServer<TData>`, which
  extends `IBeadServer`, and a service is offered on the second. The two transport servers hold `RequireCredential` and `ShareLegBSession`, and give
  their transport to the interface as an `IServerTransport` by an explicit implementation.
  `IClient` holds what every client shares: its router, its services, `Disconnect`, `Reconnect` and
  its disposal. `IClient<TTransport>` names its transport too, and one extension,
  `ClientExtensions.Connect`, connects it with that transport's own options, as the TypeScript
  side's `IClient` reads them from its transport's type.

  Its name. `IServer<TData>` maps name for name onto the TypeScript side's `IServer`, but ASP.NET
  Core's `Microsoft.AspNetCore.Hosting.Server.IServer` is imported and called in the very projects
  whose servers implement it: C# tells the two apart by arity, and a project referencing both builds
  clean, so the cost is a reader's, not the compiler's. 0003 says a name a platform holds "is not
  available to Bead", with `BeadHttpClient` its case;
  [0008](0008-three-version-axes-and-names-qualified-by-their-owner.md) kept `HealthStatus` beside
  ASP.NET's, and qualified every type the builder generates as `global::Bead.` instead. That was a
  name already in the tree; this one is new. **Chosen, the user's choice: `IBeadServer`**,
  after `BeadHttpClient`, as 0003 has it for a new name. `IClient` collides with no platform name and
  stays.

- **`./service`, one entry of `package.json`'s `exports`, which a generated file imports alone.
  Chosen**, its name following item 6's word: the service layer, the descriptors, the catalogue, the
  payload codecs and the constant of item 10.

_Conformance:_ none. _Matrix:_ none; `Connect` outside `IClient` is a type's shape, not a behaviour.

**10. The constant of the contract with generated code.**

- A version string the generated code compares at load: a mismatch found at a call's run.
- A constant per release, as connect-go's `IsAtLeastVersion1_13_0`: its name waits on a release
  number git-flow gives only as the release branch opens, so it would be renamed there should the
  number move; and the C# name needs CA1707 overruled.
- **A counter of the contract between generated code and the runtime, from 1, moved only when
  generated code needs something the runtime did not have. Chosen**, as gRPC-Go's
  `SupportPackageIsVersion9`: "The SupportPackageIsVersion variables are referenced from generated
  protocol buffer files to ensure compatibility with the gRPC version used. The latest support
  package version is 9. Older versions are kept for compatibility" (pkg.go.dev,
  `google.golang.org/grpc`). `GENERATED_CODE_SUPPORTS_VERSION_14` on the TypeScript side, and
  `GeneratedCode.SupportsVersion14` on the C# side, with no underscore, so CA1707 stands, and
  `bead::GENERATED_CODE_SUPPORTS_VERSION_14` on the Rust side: one number a contract, every side's,
  moved together, each number given its meaning on every side; 2 since the
  layer's options are typed by the service, which generated code names, 3 since it calls the
  check of a `proto` payload's records
  ([0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md)),
  4 since it generates the validators of a request's rules
  ([0035](0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md)),
  6 since its codec is the runtime's codec of a schema, which judges a message's required fields
  ([0042](0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md)),
  7 since a server class's notifiers are typed `Notifier<TNotification>` on the C# side, and a
  catalogue takes its service's id and its codes as two parameters on the TypeScript side, 8 since a file of the procedures a server's
  transports take hands each transport its `procedures`
  ([0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)),
  9 since the wiring calls the transports' factories and their option types, and a client's
  record of its commands' resolvers is `ServiceCommandResolvers` on the TypeScript side
  ([0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)),
  10 since a client's dispose disposes its transport after its router
  ([0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md)),
  11 since a call takes its payload and its options together, a service's server has no session
  type and names its connections by helpers, and a wiring calls a participant's `client` and `server`
  and, on the C# and Rust sides, `JoinedTransportServer`; on the TypeScript side, a service's file
  also calls `definersOf`, and a wiring leaves out a server transport's `createServer` and
  `WebSocketServer`; 12 since a client typed by its transport connects through itself, by
  `IClient<TTransport>` and `ClientExtensions.Connect` on the C# side and by `Client<T>` on the Rust
  side
  ([0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md));
  13 since a procedure may be admitted by several rules; 14 since a wiring gives its `report` what
  each of a program's parts reports
  ([0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md));
  and 5 beside it,
  `GENERATED_CODE_SUPPORTS_VERSION_5` of `./transcoding` and
  `GeneratedCode.SupportsVersion5`, for an output that writes a route table, which names the
  transcoding layer's types
  ([0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)).
  A runtime too old for a file lacks the constant, and the file fails its type-check (TS2724) and
  its load (a `SyntaxError` at link time), or its build (CS0117). It names no release, so nothing is
  renamed in a release branch, and the product's version, 0008's third axis, stays out of the
  runtime's names.

_Conformance:_ none. _Matrix:_ none.

**11. A validator.**

- Nothing: each resolver judges its request itself, and answers a failure of its own.
- **An optional `validate` member of a typed descriptor. Chosen**, the user's choice: a function of
  the request and its options, `failFast` and `maximumBytes`, that gives the violations it holds,
  the count of the rest and whether it stopped, which beadc fills from a `proto` request's rules
  and an application writes for any binding
  ([0035](0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md)).
  The service layer hands it to the service manager, which judges a request once its payload reads
  and before its resolver, beside the decode, so `PAYLOAD_INVALID` is answered where
  `PAYLOAD_UNDECODABLE` is; the side that requests judges before the encode when its options say
  so.

_Conformance:_ `spec/validations.json`, `spec/conversations.json`'s `checked`. _Matrix:_ the feature
rows "Payload rules" and "The service layer".

**12. The connections a notification or a command goes to.**

- By an option, a command's `connectionHandle` and a notification's `exclude`: to notify one
  connection then takes a filter, which the router asks of every subscriber, and an option left out
  by mistake notifies everyone.
- By a second record of notifiers, each taking a handle: one private function makes the one record
  for every helper, so it is written once.
- By a list read again as each notification goes: what it reaches would change between two
  notifications of one stream, with nothing in the code to say so.
- With a refusal of an empty list, or of a handle no connection has: a room empties and a client
  leaves in ordinary life.
- **By three helpers, `to`, `toEach` and `toOthers`, each taking whom it names as its parameter.
  Chosen**, the user's choice: `to(connectionHandle).command.askName(payload)`,
  `toOthers(connectionHandle).notify.countDown(payload)`. A notification with no helper goes to every
  subscriber. No standard names such a helper. .NET's CA1716 asks that a public interface give no
  member the name of a keyword of another .NET language, `To` among them. One name on every side
  weighs more, and the interface's member says so in its suppression, as `Stop` does
  ([0003](0003-one-word-one-meaning.md)).

_Conformance:_ none of its own. The conversations of the interop's `tick` and `ask` play `to` on
every side; `toEach` and `toOthers` put on each connection the frames `notify` puts. _Matrix:_ the
rows "A missing handle given to a helper" and "A fake of what a service sends".

**13. What a resolver is given.**

- The service's server class, by a function over it: the resolver then reads `on` and `offer`, which
  are not its own to call, and nothing says where a database or another service's client comes from.
- On the TypeScript side, `satisfies HelloResolvers['sayHello']` with no helper: each file writes
  the types of both parameters.
- There too, the body of the function that types a resolver, written in each generated file: the
  same lines repeated, and changed by each move of the contract.
- Two functions of the runtime's, one for a server's procedures and one for a client's commands: one
  covers every kind.
- In a wiring, the server handed to the resolvers' factory beside the service: the service's options
  are read before it, and one type of dependencies then has two values.
- **Two parameters, the application's dependencies, then what the service sends. Chosen**, the
  user's choice. The TypeScript side infers a resolver's types from its procedure, by a definer. The
  C# and Rust sides state them in the function's signature, which `beadc init` writes.

_Conformance:_ none. _Matrix:_ the row "A resolver's types".

**14. A service's resolvers given at once.**

- One `on` a procedure alone. beadc writes the type of the whole set, and each caller takes the set
  apart. A resolver left out is known only once `proceduresWithoutResolver` is read.
- A set registered whole or not at all: a check ahead of the walk on each side, for a mistake that ends
  the program at its start.
- A name of its own, `onAll` or `answer`: in a generated class it would take a name a procedure may
  have, where `on` is taken already.
- On the TypeScript side, a class's instance refused in words. The walk by the contract's names takes it
  with nothing more.
- **`on` takes one resolver or the set, beside each other. Chosen.** No standard asks that a service be
  registered whole. gRPC on Node does it by
  [`server.addService`](https://grpc.io/docs/languages/node/basics/), and Connect by
  [`router.service`](https://connectrpc.com/docs/node/implementing-services), which takes a class's
  instance as well as an object. A server takes the service's offer whole or refuses it whole, as
  the Decision says.

_Conformance:_ none. _Matrix:_ none.

## Decision

**A procedure says how it is called.** `IProcedure` and `Procedure` carry one optional member:

```ts
/**
 * A procedure's kind, how it is called: a request, a request that may also notify (spec 11.2), or a
 * command a server makes of a client. Never an envelope's kind, which is `REQUEST` for every call.
 */
export const ProcedureKind = Object.freeze({
  COMMAND: 'command',
  NOTIFIES: 'notifies',
  REQUEST: 'request',
} as const);
export type ProcedureKind = (typeof ProcedureKind)[keyof typeof ProcedureKind];

export interface IProcedure extends IProcedureAddress {
  // … its ids, name, revision, limit and deprecation
  /** Its kind; not given, nothing checks it. Never a debug event's `type`, which is a step's. */
  procedureKind?: ProcedureKind | undefined;
}
```

```csharp
/// <summary>
/// A procedure's kind, how it is called: a request, a request that may also notify (spec 11.2), or a
/// command a server makes of a client. Never an envelope's kind, which is REQUEST for every call.
/// </summary>
public enum ProcedureKind
{
    /// <summary>A request a client makes of its server.</summary>
    Request,

    /// <summary>A request whose call may open a subscription to its notifications.</summary>
    Notifies,

    /// <summary>A request a server makes of a client.</summary>
    Command,
}

public sealed record Procedure
{
    // … its ids, name, revision, limit and deprecation
    // ! named as its type: inside this record, ProcedureKind is this property, so a member written
    // here names the enum Bead.ProcedureKind
    /// <summary>Its kind; none checks nothing.</summary>
    public ProcedureKind? ProcedureKind { get; init; }
}
```

Each router checks it as a procedure is declared, by the way it is declared (spec 16.11, the table
of item 1), after its identity and before any reason of the router's own or its registry's: a
declaration refused declares nothing. A resolver is checked before it is registered and declared to
the registry; a requester before `declareRequester` hands it on; a notification before it is
registered. The refusal is the router's, as 16.10's are on each side: a `ProgrammerError`, an
`ArgumentException`, its sentence naming the procedure, its kind and what the way takes, the
TypeScript one ending with `against its kind`. The service manager checks its maker's side first,
then the same way's reasons, so a notification of a procedure whose kind is `request` is refused as
it is asked for, before its router sees it. `procedureOf` carries `procedureKind`, and a
notification asked for again with another `procedureKind` is asked for otherwise. A debug event
never lays the procedure's kind out beside its `type`.

A procedure the runtime makes callable — a resolver, a requester, a notification — is a function
that carries its procedure's members as its own, read bare, none of them a member a function has:
its `call`, `apply` and `bind` stay the platform's, which a test of `service-manager.test.ts`
holds.

**The payload codecs are public, and a protobuf message's codec is made from two functions.**

```ts
/** How one encoding reads a payload and writes a value: what does not read, or write, throws. */
export interface IPayloadCodec<Value, Given = Value> {
  readonly decode: (bytes: Uint8Array) => Value;
  readonly encode: (value: Given) => Uint8Array;
}

/** A JSON value, as spec 17 reads one. */
export type JsonValue =
  boolean | number | string | null | readonly JsonValue[] | { readonly [name: string]: JsonValue };

/** The codecs of spec 17 by their encoding's name: a reader's refusal a SyntaxError, a writer's a TypeError. */
export const PAYLOAD_CODECS: Readonly<{
  json: IPayloadCodec<JsonValue, unknown>;
  raw: IPayloadCodec<Uint8Array>;
  text: IPayloadCodec<string>;
}>;

/**
 * A codec of `codec`'s two functions, frozen: a protobuf message's, from its stock library's
 * binary reader and writer. One that is not a function is a ProgrammerError.
 */
export const payloadCodecOf: <Value, Given = Value>(
  codec: IPayloadCodec<Value, Given>
) => IPayloadCodec<Value, Given>;
```

```csharp
/// <summary>How one encoding reads a payload and writes a value; what does not, throws.</summary>
public interface IPayloadCodec<T>
{
    /// <summary>The value a payload holds.</summary>
    T Decode(ReadOnlyMemory<byte> payload);

    /// <summary>The payload of a value.</summary>
    ReadOnlyMemory<byte> Encode(T value);
}

/// <summary>The codecs of spec 17, by their encoding's name; a refusal a FormatException.</summary>
public static class PayloadCodecs
{
    public static IPayloadCodec<ReadOnlyMemory<byte>> Raw { get; }
    public static IPayloadCodec<string> Text { get; }
    public static IPayloadCodec<JsonElement> Json { get; }

    /// <summary>A codec of two functions: a protobuf message's, from its stock library's.</summary>
    public static IPayloadCodec<T> Of<T>(Func<ReadOnlyMemory<byte>, T> decode, Func<T, ReadOnlyMemory<byte>> encode);
}
```

Generated code binds a `proto` payload with the runtime's codec of its schema, `protoCodecOf`,
`ProtoCodecs.Of` and `ProtoCodec::new`
([0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md),
[0042](0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md)),
the payload's records checked before its stock library reads them; `payloadCodecOf` and
`PayloadCodecs.Of` serve a codec an application writes. What it writes, and what a `proto`
payload is, are
[0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md)'s.

**A rule says who may call a procedure, and a hook is data.**

```ts
/** Who may call a procedure: every call, a call with a session, a hook the server is given by name, or several of the last two. */
export type AdmissionRule<Hook extends string = string> =
  | 'none'
  | ListedAdmissionRule<Hook>
  | { readonly allOf: readonly ListedAdmissionRule<Hook>[]; readonly hook?: undefined };

/** One rule of an admission of several: a call with a session, or a hook by its name. */
export type ListedAdmissionRule<Hook extends string = string> =
  | 'session'
  | { readonly allOf?: undefined; readonly hook: Hook };

/** A hook: whether a call may reach its resolver, on its header and its call's session, present or not. */
export interface IAdmissionHook<Handle extends string = ConnectionHandle> {
  /** Synchronous; only `true` admits. One that throws answers PROCEDURE_FAILED, and is reported. */
  readonly admits: (request: IAdmissionRequest<Handle>) => boolean;
  /** The detail of the ACCESS_DENIED a call it refuses is answered with; none says nothing. */
  readonly detail?: string | undefined;
}
```

```csharp
/// <summary>Who may call a procedure: every call, a call with a session, a hook given by name, or several.</summary>
public sealed record AdmissionRule
{
    public static AdmissionRule None { get; }
    public static AdmissionRule Session { get; }
    public static AdmissionRule Hook(string name);
    public static AdmissionRule AllOf(IReadOnlyList<ListedAdmissionRule> rules);

    /// <summary>The hook's name, for a hook's rule; none for the others.</summary>
    public string? HookName { get; }

    /// <summary>The rules of an admission of several, in the order they are asked; empty for the others.</summary>
    public IReadOnlyList<ListedAdmissionRule> Rules { get; }
}

/// <summary>One rule of an admission of several: a call with a session, or a hook given by name.</summary>
public sealed record ListedAdmissionRule
{
    public static ListedAdmissionRule Session { get; }
    public static ListedAdmissionRule Hook(string name);
    public string? HookName { get; }
}

/// <summary>A hook: whether a call may reach its resolver, on its header and its call's session.</summary>
public sealed record AdmissionHook
{
    public required Func<AdmissionRequest, bool> Admits { get; init; }
    public string Detail { get; init; } = "";
}
```

As the service is offered, `none` gives no `beforeRequest`; `session` the side's `requireSession`;
and a hook a `beforeRequest` of its `admits` whose refusal is the router's own `ACCESS_DENIED`, with
the hook's detail, built once; and an `allOf` one that asks each of its rules' in turn. A list of fewer
than two rules, or one that holds a rule twice, is refused as the descriptor is made, and on the
TypeScript side, where a descriptor may be written whole, as the service layer is given it: a list with
nothing in it never opens a procedure. A hook a procedure names that the options lack, a hook the options
give that no procedure names, and one that is no hook, are refused as the service layer is built: a
`ProgrammerError`, an `ArgumentException`.

**A service's failures are a catalogue, and each procedure answers the ones it lists.**

```ts
/** A failure of a catalogue, by its name: its code, and why. */
export interface IListedFailure<Name extends string = string> extends IApplicationFailure {
  readonly detail: string;
  readonly failureName: Name;
}

/** A failure of a catalogue, received and told by its name: an application FailureError of its service. */
export interface IListedFailureError<Name extends string = string> extends FailureError {
  readonly procedureAddress: IProcedureAddress;
  readonly scope: typeof FailureScope.APPLICATION;
  readonly [failureNameBrand]: Name;
}

/** A service's failures, by name: their codes, a failure made of one, and a failure received told as one. */
export interface IFailureCatalogue<Name extends string> {
  readonly codes: Readonly<Record<Name, number>>;
  readonly serviceId: ServiceId;
  /** Whether `error` is the application failure `name`, received from a procedure of its service. */
  is: <Given extends Name>(error: unknown, name: Given) => error is IListedFailureError<Given>;
  of: <Given extends Name>(name: Given, detail?: string) => IListedFailure<Given>;
}

/** A catalogue; a code outside 1 to 65,535, or two names of one code, is a ProgrammerError. */
export const failuresOf: <const Name extends string>(
  serviceId: ServiceId,
  codes: Readonly<Record<Name, number>>
) => IFailureCatalogue<Name>;
```

```csharp
/// <summary>A procedure's own failure, of its service's catalogue: its code.</summary>
public interface IApplicationFailure
{
    /// <summary>Its code, from 1 to 65,535 (spec 9.5).</summary>
    ushort Code { get; }
}

/// <summary>The failure of a procedure that lists none: it has no value.</summary>
public sealed class NoFailure : IApplicationFailure { /* a private constructor, and no instance */ }

/// <summary>A refusal of admission a resolver answers: ACCESS_DENIED or SESSION_REQUIRED, and why.</summary>
public sealed record AdmissionFailure
{
    public static AdmissionFailure AccessDenied(string detail = "");
    public static AdmissionFailure SessionRequired(string detail = "");
}

/// <summary>A service's catalogue: whether a failure received is one of it.</summary>
public sealed class FailureCatalogue
{
    public FailureCatalogue(ushort serviceId);
    public ushort ServiceId { get; }

    /// <summary>Whether the exception is that application failure, from a procedure of this service.</summary>
    public bool Is(FailureException exception, IApplicationFailure failure);
}

// FailureException holds the TypeScript side's two
public bool IsApplication();
public bool IsApplication(ushort code);
public bool IsApplication(IReadOnlyCollection<ushort> codes);
public bool IsProtocol(ProtocolCode code, RouterSide? side = null);
public bool IsProtocol(IReadOnlyCollection<ProtocolCode> codes, RouterSide? side = null);
```

A resolver of the service layer answers a result, a failure its procedure lists, or a refusal of
admission. On the TypeScript side, a failure of the catalogue its procedure does not list, which only
a cast reaches, is sent as written, and its server reports a `ProgrammerError` through its router's
error event, with the call's connection: the caller hears what it would hear without the layer. On
the C# side, the procedure's failure class is its list, and no other value reaches `Fail`.

**A procedure's descriptor is one object, with its validator.**

```ts
/** What every descriptor holds. */
export interface IDescriptorInit {
  readonly admission: AdmissionRule;
  readonly failures: Readonly<Record<string, number>>;
  readonly procedure: IProcedure;
  readonly request: IPayloadCodec<unknown, never>;
  readonly result: IPayloadCodec<unknown, never>;
  /** Judges a request by its rules, giving its violations, the count of the rest and whether it stopped; none judges nothing. */
  readonly validate?: ((request: unknown, options?: IValidateOptions) => IJudged) | undefined;
}

/** What a validator is given: whether it stops at its first violation, and its detail's bound. */
export interface IValidateOptions {
  readonly failFast?: boolean | undefined;
  readonly maximumBytes?: number | undefined;
}

/** A request's descriptor, `notification` given for a procedure that notifies: its procedure's kind set. */
export const requestOf: <const Init extends IRequestInit>(init: Init) => RequestDescriptor<Init>;

/** A command's descriptor: a command never notifies. */
export const commandOf: <const Init extends IDescriptorInit>(init: Init) => CommandDescriptor<Init>;
```

```csharp
/// <summary>A procedure of the service whose type tag is TService, whatever its kind.</summary>
public interface IServiceProcedure<TService>
{
    Procedure Procedure { get; }
    AdmissionRule Admission { get; }
}

public sealed class RequestProcedure<TService, TRequest, TResult, TFailure> : IServiceProcedure<TService>
    where TFailure : IApplicationFailure
{
    public RequestProcedure(Procedure procedure, ProcedureBindings<TRequest, TResult> bindings);
}

public sealed class RequestProcedure<TService, TRequest, TResult, TNotification, TFailure> : IServiceProcedure<TService>
    where TFailure : IApplicationFailure
{
    public RequestProcedure(Procedure procedure, ProcedureBindings<TRequest, TResult, TNotification> bindings);
}

public sealed class CommandProcedure<TService, TRequest, TResult, TFailure> : IServiceProcedure<TService>
    where TFailure : IApplicationFailure
{
    public CommandProcedure(Procedure procedure, ProcedureBindings<TRequest, TResult> bindings);
}

/// <summary>A procedure's admission and its payloads' codecs.</summary>
public sealed record ProcedureBindings<TRequest, TResult>
{
    public required AdmissionRule Admission { get; init; }
    public required IPayloadCodec<TRequest> Request { get; init; }
    public required IPayloadCodec<TResult> Result { get; init; }
    public RequestValidator<TRequest>? Validate { get; init; }
}

/// <summary>Judges a request by its rules: the violations it holds, the count of the rest and whether it stopped.</summary>
public delegate Judged RequestValidator<in TRequest>(TRequest request, ValidateOptions options);

// and ProcedureBindings<TRequest, TResult, TNotification>, with a required Notification
```

A descriptor sets its procedure's `procedureKind`: `request` or `notifies` by `requestOf` and the request
classes, as `notification` is given or not, and `command` by `commandOf` and `CommandProcedure`; a
procedure that states another is refused as the descriptor is made, and so is a codec missing. A
descriptor is no declaration: its identity and its kind are checked as it is declared (spec 16.10),
by `on`, `offer`, or the client side's building.

`validate` is beadc's for a `proto` request whose message holds rules, and the application's
otherwise. The side that answers hands it, with its options' `failFast`, to its service manager,
which judges the decoded request before the resolver: a server's resolvers, and a client's command
resolvers. A request its rules refuse is answered `PAYLOAD_INVALID`, its violations in its detail,
and its resolver never called; a validator that throws is answered `PROCEDURE_FAILED` and reported
(spec 9.5, 18.2). The side that requests judges its value before the encode when its options say so,
`validates`: a client's requests and subscribing requests, and a server's commands, whose server
takes the option too. A refusal fails the call before anything goes with `PAYLOAD_INVALID` and the
same detail, counted as a call refused before it goes. `failFast`, in the options of the side that
answers and of the side that requests, stops a judging at its first violation.

**One layer serves and calls a service, in each runtime.**

```ts
/** What a service's server sends to one connection: its commands and its notifications. */
export interface IServiceConnection<S extends ServiceProcedures> {
  /** Each command, by its name; one called before the service is offered is a ProgrammerError. */
  readonly command: ServiceCommands<S>;
  readonly notify: ServiceNotifiers<S>;
}

/** What it sends to several connections: its notifications. */
export type IServiceConnections<S extends ServiceProcedures> = Pick<IServiceConnection<S>, 'notify'>;

/** What a service sends: to every subscriber, or to the connections a helper names. */
export interface IServiceOutbound<S extends ServiceProcedures> {
  /** Notifies each procedure's subscribers; before the service is offered, it sends nothing and resolves. */
  readonly notify: ServiceNotifiers<S>;
  /** To one connection. */
  readonly to: (connectionHandle: TransportServerConnectionHandle) => IServiceConnection<S>;
  /** To each connection of a list, once each. */
  readonly toEach: (
    connectionHandles: Iterable<TransportServerConnectionHandle>
  ) => IServiceConnections<S>;
  /** To every connection but one. */
  readonly toOthers: (connectionHandle: TransportServerConnectionHandle) => IServiceConnections<S>;
}

/** The server side of a service, offered on one Bead server. */
export interface IServiceServer<S extends ServiceProcedures> extends IServiceOutbound<S> {
  /** Offers every resolver, now and later, on `server`; a second offer is a ProgrammerError. */
  offer: (
    server: Pick<IServer<IServerTransportLike>, 'requireSession' | 'router' | 'services'>
  ) => void;
  /** Registers a procedure's resolver, before or after `offer`; twice for one procedure is a ProgrammerError. */
  on: <Name extends AnsweredName<S>>(
    name: Name,
    callback: ServiceResolverCallback<S[Name]>
  ) => void;
  /** The procedures a client calls that no `on` answers: the router answers them PROCEDURE_UNKNOWN. */
  proceduresWithoutResolver: () => readonly IProcedure[];
}

export const createServiceServer: <const S extends ServiceProcedures>(
  procedures: S,
  ...options: ServiceServerOptions<S>
) => IServiceServer<S>;

/** The client side of a service, over one Bead client. */
export interface IServiceClient<S extends ServiceProcedures> {
  /** The notification of each procedure that notifies, at the window its caller gave, or none. */
  readonly notifications: {
    readonly [Name in NotifyingName<S>]: INotification<
      GivenOf<S[Name]['request']>,
      ValueOf<S[Name]['notification']>
    >;
  };
  /** A requester of each procedure its server answers, made as the client side is built. */
  readonly request: {
    readonly [Name in AnsweredName<S>]: IRequest<
      GivenOf<S[Name]['request']>,
      ValueOf<S[Name]['result']>
    >;
  };
  /** Registers the resolver of a command it answers; twice for one command is a ProgrammerError. */
  on: <Name extends CommandName<S>>(name: Name, callback: ServiceResolverCallback<S[Name]>) => void;
}

/** What a client side is given besides its Bead client: a window for each procedure that notifies, whether it validates, and whether a judging stops at its first violation. */
export interface IServiceClientOptions<S extends ServiceProcedures> {
  readonly failFast?: boolean | undefined;
  readonly validates?: boolean | undefined;
  readonly windows?: { readonly [Name in NotifyingName<S>]?: number | undefined } | undefined;
}

export const createServiceClient: <const S extends ServiceProcedures>(
  procedures: S,
  client: IClient,
  options?: IServiceClientOptions<S>
) => IServiceClient<S>;
```

`ServiceServerOptions<S>` is an optional options object for a service whose procedures name no
hook, and a required one, its `admissions` required, for one that names any, so
`createServiceServer(procedures)` holds for the first; beside its admissions it takes `failFast`,
and `validates` for its commands. A client side takes its Bead client as a parameter of its own,
and its options after it, every one optional, as Connect-ES's
`createClient(service, transport)` takes its transport.

```csharp
/// <summary>The server side of the service whose type tag is TService, offered on one Bead server.</summary>
public sealed class ServiceServer<TService>
{
    // the options required in the one that takes them, and none for procedures that name no hook (0007)
    public ServiceServer(IReadOnlyList<IServiceProcedure<TService>> procedures, ServiceServerOptions<TService> options);
    public ServiceServer(IReadOnlyList<IServiceProcedure<TService>> procedures);

    public void On<TRequest, TResult, TFailure>(
        RequestProcedure<TService, TRequest, TResult, TFailure> procedure,
        ServiceResolverCallback<TRequest, TResult, TFailure> callback)
        where TFailure : IApplicationFailure;

    public void On<TRequest, TResult, TNotification, TFailure>(
        RequestProcedure<TService, TRequest, TResult, TNotification, TFailure> procedure,
        ServiceNotificationResolverCallback<TRequest, TResult, TFailure> callback)
        where TFailure : IApplicationFailure;

    public void Offer(IBeadServer server);

    // the command to the connection its handle names
    public Command<TRequest, TResult> CommandOf<TRequest, TResult, TFailure>(
        CommandProcedure<TService, TRequest, TResult, TFailure> procedure,
        string connectionHandle)
        where TFailure : IApplicationFailure;

    public Notifier<TNotification> NotifierOf<TRequest, TResult, TNotification, TFailure>(
        RequestProcedure<TService, TRequest, TResult, TNotification, TFailure> procedure,
        Recipients? recipients = null)
        where TFailure : IApplicationFailure;

    public IReadOnlyList<Procedure> ProceduresWithoutResolver();
}

/// <summary>What a service's server sends to one connection: its commands and its notifications.</summary>
public sealed class ServiceConnection<TCommands, TNotifiers>
{
    public required TCommands Command { get; init; }
    public required TNotifiers Notify { get; init; }
}

/// <summary>What it sends to several connections: its notifications.</summary>
public sealed class ServiceConnections<TNotifiers>
{
    public required TNotifiers Notify { get; init; }
}

/// <summary>The hooks a server side of TService is given, as the layer reads them: each by the name its procedures give it.</summary>
public interface IServiceAdmissions<TService>
{
    IReadOnlyDictionary<string, AdmissionHook> ToDictionary();
}

/// <summary>What a server side of TService is given: its hooks, an empty record where its procedures name none.</summary>
public sealed record ServiceServerOptions<TService>
{
    public required IServiceAdmissions<TService> Admissions { get; init; }
    public bool FailFast { get; init; }
    public bool Validates { get; init; }
}

/// <summary>The client side of the service whose type tag is TService, over one Bead client.</summary>
public sealed class ServiceClient<TService>
{
    public ServiceClient(IReadOnlyList<IServiceProcedure<TService>> procedures, IClient client, ServiceClientOptions<TService>? options = null);

    public Request<TRequest, TResult> RequesterOf<TRequest, TResult, TFailure>(
        RequestProcedure<TService, TRequest, TResult, TFailure> procedure)
        where TFailure : IApplicationFailure;

    // and RequesterOf for a procedure that notifies: its requester opens no subscription
    public INotification<TRequest, TNotification> NotificationOf<TRequest, TResult, TNotification, TFailure>(
        RequestProcedure<TService, TRequest, TResult, TNotification, TFailure> procedure)
        where TFailure : IApplicationFailure;

    public void On<TRequest, TResult, TFailure>(
        CommandProcedure<TService, TRequest, TResult, TFailure> procedure,
        ServiceResolverCallback<TRequest, TResult, TFailure> callback)
        where TFailure : IApplicationFailure;
}

/// <summary>The window of each procedure of TService that notifies, as the layer reads them: each by its name, null where it goes unpaced.</summary>
public interface IServiceWindows<TService>
{
    IReadOnlyDictionary<string, int?> ToDictionary();
}

/// <summary>What a client side of TService is given besides its Bead client: a window for each procedure that notifies, whether it validates, and whether a judging stops at its first violation.</summary>
public sealed record ServiceClientOptions<TService>
{
    public IServiceWindows<TService>? Windows { get; init; }
    public bool Validates { get; init; }
    public bool FailFast { get; init; }
}

/// <summary>A service's hooks, as generated code writes them, and as a service written without beadc writes them: a required member a hook.</summary>
public sealed class GreeterAdmissions : IServiceAdmissions<GreeterProcedures>
{
    public required AdmissionHook Loud { get; init; }

    IReadOnlyDictionary<string, AdmissionHook> IServiceAdmissions<GreeterProcedures>.ToDictionary()
    {
        return new Dictionary<string, AdmissionHook> { ["loud"] = Loud };
    }
}

// and GreeterWindows : IServiceWindows<GreeterProcedures>, an int? a procedure that notifies

/// <summary>How a resolver of the service layer answers: a result, a failure its procedure lists, or a refusal.</summary>
public interface IServiceResponse<TResult, TFailure> where TFailure : IApplicationFailure
{
    Task Answer(TResult result);
    Task Fail(TFailure failure, string detail = "");
    Task Fail(AdmissionFailure refusal);
}

// IServiceNotificationResponse<TResult, TFailure> adds Task<uint> RegisterNotification();
// ServiceResolverCallback<TRequest, TResult, TFailure> and ServiceNotificationResolverCallback<…> are the delegates
```

C# computes no type from another's members. A service's hooks and windows are records that its
generated code, or its author, writes, one for every service, which the layer reads through an
interface tied to the service's tag. A hook left out does not compile on the TypeScript and C#
sides, nor through the Rust side's generated `<Name>Admissions`, every hook a required field, and
past it the Rust side's `ServiceServer::new` refuses it, a `ProgrammerError`. A service written
without beadc writes its records as the tests' `GreeterAdmissions` does. Each record implements its
interface's `ToDictionary()` explicitly, a conversion named as .NET's Framework Design Guidelines
name one, so a hook named `toDictionary` still builds beside it; the layer calls it once, as it is
built.

The sessions stay the Bead server's own, read and written through its `sessions`, whose type its
service's server never states. The TypeScript side's response is the runtime's, narrowed: `response(result)`, or `response(null,
failure)` with `failure` an `IListedFailure` of a name its procedure lists or an `AdmissionFailure`;
a procedure that notifies adds `registerNotification()`. `IServiceResponse` is a type alias despite
its `I`, since a conditional type is no interface. The C# side's `ProceduresWithoutResolver` is a method, as `Gauges` is.

What the layer refuses, as it is built or used:

| Mistake                                                                                                                        | TypeScript                                      | C#                                                                                | Rust                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `on` twice for one procedure, offered or not                                                                                   | `ProgrammerError`                               | `ArgumentException`, as the router's second resolver                              | `ProgrammerError`                                                                             |
| `on` of a name the service lacks, or of a command on the server side, a request on the client side                             | compile error; `ProgrammerError` past the types | compile error                                                                     | compile error through the generated classes; `ProgrammerError` past them                      |
| `on` of a command admitted by a hook, on the client side                                                                       | `ProgrammerError`                               | `ArgumentException`                                                               | `ProgrammerError`                                                                             |
| `offer` twice                                                                                                                  | `ProgrammerError`                               | `InvalidOperationException`                                                       | `ProgrammerError`                                                                             |
| `offer` again, or `on`, once its server refused its offer                                                                      | `ProgrammerError`                               | `InvalidOperationException`                                                       | `ProgrammerError`                                                                             |
| a command called before `offer`                                                                                                | `ProgrammerError`                               | `InvalidOperationException`                                                       | `ProgrammerError`                                                                             |
| a hook a procedure names, missing from the options; one the options give that no procedure names                               | compile error for a literal; `ProgrammerError`  | compile error for a record; `ArgumentException` past it                           | compile error for the generated options; `ProgrammerError` past them, as the service is built |
| a hook that is no hook                                                                                                         | `ProgrammerError`                               | `ArgumentException`                                                               | compile error                                                                                 |
| a handle that may be missing, given to `to` or `toOthers`, or in `toEach`'s list                                               | compile error under `strict`; `ProgrammerError` | compile warning; `ArgumentNullException`, `ArgumentException` for one in the list | compile error                                                                                 |
| one handle, or what does not iterate, given to `toEach`                                                                        | compile error; `ProgrammerError`                | compile error                                                                     | compile error                                                                                 |
| two procedures at one address in one list, on either side, whatever their names and kinds, or one descriptor given twice       | `ProgrammerError`, before a hook or a window    | `ArgumentException`, before a hook or a window                                    | `ProgrammerError`, before a hook or a window                                                  |
| a second service id in one list, on either side, or one name at two addresses, two names one by spec 16.6                      | `ProgrammerError`, before a hook or a window    | `ArgumentException`, before a hook or a window                                    | `ProgrammerError`, before a hook or a window                                                  |
| a window for a procedure that does not notify                                                                                  | compile error for a literal; `ProgrammerError`  | compile error for a record; `ArgumentException` past it                           | compile error for the generated windows; `ProgrammerError` past them                          |
| a window that is not a whole number above 0                                                                                    | `ProgrammerError`, the notification's           | `ArgumentException`, the notification's                                           | `ProgrammerError` for 0, a `u64` holding no fraction                                          |
| a second client side over one Bead client, at another window                                                                   | `ProgrammerError`, item 8's                     | `InvalidOperationException`, item 8's                                             | `ProgrammerError`                                                                             |
| a second client side over one Bead client, a notifying procedure given another payload, its own, its request's or its result's | `ProgrammerError`, among the codecs Bead makes  | `InvalidOperationException`, among value types                                    | `ProgrammerError`, among codec types                                                          |
| an unlisted failure code answered                                                                                              | sent as written; `ProgrammerError` reported     | no counterpart: the failure class holds its procedure's list alone                | sent as written; reported                                                                     |

**One list holds one procedure an address.** Were such a list built, a call of the second, a client's
request or a server's command, would be answered by the first's resolver, and a service server given
a resolver of each would be refused at its `offer`, past what can be read. The address alone decides,
so a request and a command at one address are refused too: a procedure has one kind (spec 16.11), and
`beadc check` refuses a blueprint that gives an id twice (`PROCEDURE_ID_UNIQUE`). A service that
needs both is two service servers and two client sides. A list describes a procedure once, whatever
its codecs and its revision.

The refusal reads the list before anything is declared, so it comes before the reasons of spec
16.10, which each procedure meets as it is declared: two at `0/1` are told of their address. It reads
one list. What two service servers or two client sides declare meets at their router, which refuses a
second resolver, at their service manager, which refuses a notification asked for otherwise, and at a
registry where a side counts
([0017](0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md)).

**One list is of one service, and holds a name once.** A side refuses, as a service is built, a
procedure whose service id is not the first one's, `report is at 10/1, where the service holds hello
at 9/1: a service has one id`, and one whose name another holds, `getHttpStatus is at 9/2, where the
service holds getHTTPStatus at 9/1: a name has one address`. The first at fault in the list is told;
on the TypeScript side the list is a record, whose integer-like keys come first. At fault twice, a
procedure is told of its address, or of its service's id, before its name.

A list of two ids is two services, where this layer serves one. For a name, spec 16.7 asks for one
address. A side that counts holds to it by its registry (debugging 7.3), a client side as it is built
and a service server at its `offer`; the list holds to it whether the side counts or not, before
anything is offered. A trace, a filter and a series tell a procedure by its service and its name, and
on the C# and Rust sides a window is given by that name.

Three other ways were weighed. With a window given by its descriptor on those two sides, or a window
alone refused for a name two procedures have, a list would still be taken or refused by whether its
side counts. A refusal by the router would forbid what several services declare: the router and the
service manager take several services, and one name at two addresses. Two service servers and two
client sides of one id hold a name each, and each client side gives it a window of its own.

A procedure whose own identity is at fault is told of that, never as a second service or a second
address: before a list is refused for either, its procedures meet the first two reasons of spec 16.10,
in order, up to the one refused. A list with neither fault leaves each identity to its declaration.

Two services are two offers, and nothing offers both whole or not at all: the first stands when the
second is refused. Each service takes the hooks its own procedures name, so one record of hooks given
to both is refused where a service names not all of them.

A list that holds a service at two revisions is taken, though spec 16.7 asks for one: a revision never
travels, and a registry counts both into the service's series.

**An offer is taken whole or refused whole.** A server refuses an offer for one procedure: an address
another resolver has, a payload limit it cannot hold, a name or a place its registry refuses. It then
holds none of the service's resolvers, and its registry none of the names, the places under
`maximumProcedures` or the series the offer asked for. The refusal is the one the first procedure at
fault meets alone, in the order the service gives them, its commands first.

- The service registers its procedures as one batch. The router holds its table and its registry
  through the batch and adds nothing it cannot keep, so of two offers made at once on two threads that
  share an address, one is taken whole and the other leaves nothing.
- The service whose offer was refused is spent, as one offered is: it is offered nowhere else, a
  resolver given to it is refused, `late is given to a service whose offer was refused`, its commands
  are refused as before an offer, and its notifiers send nothing. An application that has a way on
  builds another service, over what it changed.
- A resolver given while the offer is under way joins it, whichever thread gives it. One given as the
  batch is taken waits for its end, then registers alone or is refused.
- What the offer asks of its server is read before the batch, with no lock held, its admission of a
  session only for a service that asks for one, whose offer is refused by a server that gives none: a
  rule left without its admission would admit every call. A server an application writes may give a
  resolver there, or wait on a thread that does. It may offer another service, whose offer is its
  own: taken, it stands whatever becomes of the first.
- An offer in which the application's own code fails, a member of its server that throws or a codec
  that panics as it is copied, spends its service as a refusal does.
- The batch is the package's own: `IRouterLike` has no member for it. A service manager over a router
  an application writes registers one procedure at a time, so an offer refused there leaves those
  before the one at fault. The C# side calls such a router with no lock of the service held.
- On the C# side, a call may reach a resolver before its registration returns, over a router an
  application writes, since another thread may make it. The procedure's notifier is held from that call
  on, and what the call notifies on its procedure reaches the subscribers of the address. That holds
  even where the router refuses the resolver after the call, for an address another resolver has. Once
  refused, a resolver notifies nobody.
- On the TypeScript side, a registration ends in the turn it began, and a router calls a resolver once it
  returned. One called sooner runs at once, and what it notifies to its subscribers before the
  registration returned is sent to nobody. A call made to wait for that end would miss a notification
  sent in the same turn, run after a later call, and miss its own abort.

What an application registers in several calls is taken one call at a time: a set given to `on` after
the offer, and a client side as it is built. One refused in the middle leaves those before it, as the
walk of a set does.

**A generated class is printed over its side's pick.** beadc writes a service's `<Svc>Procedures`
whole, every procedure its output's `server`, `client` or `gateway` selects, and prints the server
class and its types over those its `server` selects, the client class and its types over those its
`client` selects, each pick a list the layer takes as it takes the whole
([0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)): an unexported frozen
object on the TypeScript side, the internal lists `Served` and `Called` beside `All` on the C# side,
an `on_<procedure>` for each procedure it serves on the Rust side
([0051](0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md)).
A resolver of a procedure its server class does not serve is a type error on the TypeScript side,
no method on the Rust side (E0599), and an `ArgumentException` as `On` is called on the C# side,
where the descriptors of one service share one type tag: a platform row of `docs/support.md`.

**A call takes its payload, then its options, in one call.**

```ts
export interface IRequest<RequestPayload, ResponsePayload> extends IProcedure {
  (requestPayload: RequestPayload, options?: IRequestOptions): Promise<ResponsePayload>;
}

export interface INotification<RequestPayload, NotificationPayload> extends INotificationLike {
  (
    requestPayload: RequestPayload,
    callback: (notification: NotificationPayload) => unknown,
    options?: IRegistrationOptions
  ): Promise<INotificationRegistration>;
}

/** A command to one connection. */
export type ICommand<RequestPayload, ResponsePayload> = (
  requestPayload: RequestPayload,
  options?: ICommandOptions
) => Promise<ResponsePayload>;
```

```csharp
public delegate Task<TResponse> Request<in TRequest, TResponse>(TRequest payload, RequestOptions? options = null);

public delegate Task<TResponse> Command<in TRequest, TResponse>(TRequest payload, CommandOptions? options = null);

// INotification<TRequest, TNotification>
Task<INotificationRegistration> Register(TRequest payload, Func<TNotification, Task> callback, RegistrationOptions? options = null);
```

A request takes `IRequestOptions`. A command, a request a server makes (spec 16.11), takes
`ICommandOptions`, which extends it with its close on timeout; its connection is named by the helper
that gives the command, so each of its options is optional. A subscribing call takes
`IRegistrationOptions`, which names no credential. The Rust side's `Request::call` takes the payload
and `&RequestOptions`, and its `Command::call` the payload and `&CommandOptions`; each sends the call
as it is made, its `ServiceCall` only waiting for the outcome
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)).

**A connection is named by a helper.**

| Helper                              | Takes                   | Gives                  |
| ----------------------------------- | ----------------------- | ---------------------- |
| `to`, `To`, `to`                    | one handle              | `command` and `notify` |
| `toEach`, `ToEach`, `to_each`       | a list of handles       | `notify`               |
| `toOthers`, `ToOthers`, `to_others` | the one handle left out | `notify`               |

```ts
await notify.messagePosted(message); // every subscriber
await to(connectionHandle).notify.messagePosted(message); // one connection
await toOthers(connectionHandle).notify.messagePosted(message); // every connection but one
await toEach(room.handles).notify.messagePosted(message); // the connections of a list
await notify.messagePosted(message, { filter: isAdmin }); // those a rule keeps
const { name } = await to(connectionHandle).command.askName({ question });
```

```csharp
await hello.To(handle).Notify.CountDown(tick);
var answer = await hello.To(handle).Command.AskName(question);
```

```rust
hello.to(&handle).notify().count_down.notify(tick, &NotifyOptions::default()).await;
let answer = hello.to(&handle).command().ask_name.call(question, &CommandOptions::default())?.await?;
```

- A command goes through `to` alone, since it waits for one connection's answer.
- `toEach` copies its list as it is called, so a list that grows after is not read again. The list is
  anything that iterates: `Iterable`, `IEnumerable<string>`, `IntoIterator<Item = &ConnectionHandle>`.
  A handle given twice is notified once, and an empty list reaches nobody.
- A handle no connection has reaches nobody by `notify`, and `toEach` passes over it; `toOthers` of it
  reaches everyone. A command to it fails by a `DisconnectError`, "is not an open connection".
- `to` reaches every subscription of its connection: its own session's, and one for each credential
  presented on it (spec 11.3). `toOthers` leaves out a connection and not a person, who may have two.
- `filter` combines with each: a subscription is notified when the helper names its connection and
  the filter keeps it.
- The notification is encoded once, whatever it reaches. The router looks each named connection up,
  and walks every subscriber for `notify` and `toOthers` alone.
- What a helper gives may be kept, for a stream in a task of its own, since it holds a handle and no
  connection. Once that connection closes, a notification reaches nobody and a command fails.
- A command called before its service is offered is refused at the call on every side: a
  `ProgrammerError`, an `InvalidOperationException`, `Err`. The W3C TAG's _Writing Promise-Using
  Specifications_ (§4.1.1) has a function that gives a promise never throw. It guides the web
  platform's own functions, and one behaviour on every side weighs more here.

What a service sends is one type, whole: `IServiceOutbound` on the TypeScript side, and the
`<Name>Outbound` beadc writes for each service on every side, with `notify`, `to`, `toEach` and
`toOthers`. A service's server has the same four; on the C# and Rust sides it gives the whole as
`Outbound` and `outbound()` too. The calls are plain functions on the TypeScript side and delegates
on the C# side, so an object of them is a fake in a test; a Rust `Command` and `Notifier` have
private fields, and a test offers the service over the in-memory transport
([0036](0036-an-in-memory-transport-connects-two-routers-of-one-process.md)).

A procedure of the service manager's has the same words:

```ts
/** A command as a server's manager makes it: its call to one connection, by `to`. */
export interface ICommandRequester<
  RequestPayload,
  ResponsePayload,
  Handle extends string = ConnectionHandle,
> extends IProcedure {
  to: (connectionHandle: Handle) => ICommand<RequestPayload, ResponsePayload>;
}

/** Which connections a notification goes to: those named, or every one but one. */
export type Recipients<Handle extends string = ConnectionHandle> =
  | { readonly except: Handle; readonly only?: undefined }
  | { readonly except?: undefined; readonly only: ReadonlySet<Handle> };

await server.services.getCommand(askName, dependencies).to(connectionHandle)({ question });
await news.toOthers(connectionHandle)('others', { key: 1 }); // news, a notification's resolver
```

`getCommand`, `GetCommand` and `get_command` give a requester whose one way to call is `to`. A
notification's resolver has `notify`, `to`, `toEach` and `toOthers`, each of the three giving a
notifier; on the Rust side the four are the `Notifier`'s, and a helper called on what another gave
replaces it. Below the managers, a router's `notify` takes its `recipients` in its request, every
connection when none is given: the type is `Recipients` on every side.

**A resolver is given the application's dependencies, then what its service sends.** The second
parameter is the service's `<Name>Outbound`, and for a client's command, its client class. The first
is a type of the application's own, which the resolvers of a service share.

```ts
/** A definer for each procedure of a service: it gives back the resolver it is given, typed. */
export type ServiceDefiners<S extends ServiceProcedures, Dependencies, Client = IServiceClient<S>> = …;

export const definersOf: <Dependencies extends object = object, Client = never>() => <
  const S extends ServiceProcedures,
>(
  procedures: S
) => ServiceDefiners<S, Dependencies, …>;

// in a service's generated file
export const helloDefiners = <Dependencies extends object = object>(): ServiceDefiners<
  typeof HelloProcedures,
  Dependencies,
  HelloClient
> => {
  return definersOf<Dependencies, HelloClient>()(HelloProcedures);
};

// the application's own, in the resolver's file
export const countDown = helloDefiners<IDependencies>().countDown((_dependencies, { to }) => {
  return async ({ payload, connectionHandle }, response) => {
    await response({ ticks: payload.from + 1 });
    await to(connectionHandle).notify.countDown({ remaining: payload.from });
  };
});
```

```csharp
public static ServiceResolverCallback<SayHelloRequest, SayHelloResponse, HelloFailures.SayHello> Of(Dependencies dependencies, HelloOutbound hello)
```

```rust
/// A call a resolver answers: its request, and what answers it.
#[non_exhaustive]
pub struct ResolverCall<Req: PayloadCodec, Res: PayloadCodec> {
    pub request: RequestProps<Req::Value>,
    pub response: Response<Res>,
}

/// The callback `answer` makes, handed a clone of `given` at each call.
pub fn resolver_of<Given, Req, Res, F, Fut>(given: &Given, answer: F) -> ResolverCallback<Req, Res>

// the application's own, `Given` holding its dependencies and the service's outbound
pub async fn answer(
    given: Given,
    call: ResolverCall<ProtoCodec<SayHelloRequest>, ProtoCodec<SayHelloResponse>>,
) -> Result<(), ResolverError>
```

- A definer exists for every procedure, a command's among them, and gives back the resolver it was
  given. `HelloResolvers` and `HelloCommandResolvers`, as the return types of the functions that
  gather a service's resolvers, refuse a procedure left out and one of the wrong side.
- Each resolver's file makes the definer it uses. In `dependencies.ts`, which `beadc init` never writes
  again, a second service's definer would meet the first's name.
- A service written by hand calls `definersOf<Dependencies>()(procedures)`, and writes its
  dependencies' type alone.
- The C# runtime adds nothing for it: a resolver is a delegate, and its function takes the two.
- In Rust, `ResolverCall` is `#[non_exhaustive]`, so a pattern that takes it apart ends with `..`.
  `bead::Call` keeps its name, the outcome of a call a side makes.

The dependencies are made where the server is known, so that a resolver that signs a caller in holds
the server's sessions: a service of a wiring is one function of the server, which gives the
service's options and its resolvers
([0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)).

**`on` takes one resolver, or a service's whole set.** A server takes its `HelloResolvers`, and a client
that answers commands its `HelloCommandResolvers`:

```ts
hello.on(helloResolversOf(dependencies, hello));
```

```csharp
hello.On(HelloResolversOf.Of(dependencies, hello.Outbound));
```

```rust
hello.on(resolvers(&dependencies, &hello.outbound()))?;
```

- The single `on`, `On` and `on_<procedure>` stay beside it, and it is taken before `offer` and after
  it, as they are.
- It registers in the contract's order, whatever order the set was written in.
- A procedure registered already is refused with the single `on`'s error, where the walk meets it. Those
  before it stay registered.
- A set that leaves a procedure out does not compile.

A TypeScript set is an object, so it has more rules:

- A class's instance is a set: the walk reads each name of the contract on it, its prototype included,
  and calls each resolver on the instance.
- An object literal that names a procedure the service does not answer is refused by the single `on`'s
  error, before any resolver is registered. A class's fields of its own are not looked at.
- A member left out, `undefined`, or inherited from `Object.prototype` is not registered, and
  `proceduresWithoutResolver` tells it.
- A set that is no object is refused by a `ProgrammerError` before any resolver is registered:
  `a service's resolvers are given by an object`. So is a member that is no function:
  `sayHello's resolver is no function`. The single `on` refuses such a member by the same words.
- `on` is two methods with `this: void`, its set typed `ServiceResolvers<S> & object`, or
  `ServiceCommandResolvers<S> & object` on the client, so code generic over `S` can call it. As a
  property of two call signatures, `IServiceServer<S>` would no longer pass as
  `IServiceServer<ServiceProcedures>`.

`on({})` compiles on a service with nothing to register, and registers nothing.

**A notify filter takes one argument.**

```ts
/** Who holds a subscription: a connection, and the session it is in. */
export interface ISubscriber<Handle extends string = ConnectionHandle> {
  readonly connectionHandle: Handle;
  /**
   * The session its subscription is in as the notification goes; none when it is in none. Its data
   * is the session's (spec 13.10), which may differ from what the call that subscribed ran with.
   */
  readonly session?: ICallSession | undefined;
}

export interface INotifyOptions<Handle extends string = ConnectionHandle> {
  filter?: ((subscriber: ISubscriber<Handle>) => boolean) | undefined;
  key?: NotificationKey | undefined;
}
```

```csharp
/// <summary>Who holds a subscription: a connection, and the session it is in.</summary>
public readonly record struct Subscriber
{
    /// <summary>Its connection.</summary>
    public required string ConnectionHandle { get; init; }

    /// <summary>The session its subscription is in as the notification goes; null when it is in none.</summary>
    public CallSession? Session { get; init; }
}

// NotifyOptions.Filter and NotifyRequest.Filter: Func<Subscriber, bool>?

/// <summary>What a router's notify is given beside its payload: the procedure, and whom it goes to.</summary>
public sealed record NotifyRequest
{
    public required ProcedureAddress Procedure { get; init; }
    public Recipients Recipients { get; init; } = Recipients.Every;
    public Func<Subscriber, bool>? Filter { get; init; }
    public object? Key { get; init; }
}

// IRouterLike
Task Notify(ReadOnlyMemory<byte> payload, NotifyRequest request);
Task Notify(Exception unwritten, NotifyRequest request);
```

On the Rust side, `Subscriber` has the member `session: Option<Arc<CallSession>>`. A subscription in
its connection's session has that one, with no identifier, and one in a credential's session has the
credential's. A procedure admitted by `none` or by a hook lets a call in no session subscribe (spec
11.3, 13.6): its `session` is absent until its connection logs in. A filter that throws sends the
notification to nobody.

A filter by role leaves out a subscriber in no session, and one whose token was withdrawn:

```ts
const rolesOf = (session: ICallSession | undefined): readonly unknown[] => {
  const { jti, roles } = (session?.data ?? {}) as { jti?: unknown; roles?: unknown };

  return withdrawn.has(jti) || !Array.isArray(roles) ? [] : roles;
};

await notify.orderChanged(order, {
  filter: ({ session }) => {
    return rolesOf(session).includes('admin');
  },
});
```

The router's `notify` takes the same filter, so one shape exists. The TypeScript side's
`notify(payload: Uint8Array | Error, { filter?, key?, procedure, recipients? })` and the C# side's
two overloads are one shape, the overloads the union's two arms.

**A notification asked for again at another window is refused**, after the procedure's identity,
as another name, revision, deprecation or limit is: a `ProgrammerError` naming both windows (`… is
already a notification with window 4, not 1`), and on the C# side an `InvalidOperationException`,
as "asked for otherwise" is. The same window, or none twice, gives the same notification.

**One asked for again with another payload is refused too**, `1/8 is already a notification of other payloads`,
whichever of the three differs: the notification's, its request's or its result's. A protobuf message is told by
its full name on every side, and each proto codec names the one it reads. One message is one payload, however
many times it is generated or its module is loaded, and two messages are two. Any other payload is told by its
type, the C# and Rust sides comparing the types of the values. The Rust side tells two codecs that Bead makes by
their own types, also in an `Arc`, so there text and JSON of one string are two payloads. A codec that names nothing does not make
one payload of two that are named otherwise. A TypeScript type is gone at run time, so there each codec Bead
makes carries its encoding, `json`, `text` or `raw`: JSON is one payload, whatever its type, where the two other
sides tell two JSON types apart. That mark is kept by the codec's functions, since a serializer is given those
and never the codec, and `IPayloadCodec` gains no member. A codec an application wrote names nothing, and the
TypeScript side compares it with nothing: another serializer is never refused for it, and has a copy of its own,
a row of the [matrix](../support.md). There, each payload is compared with the first codec that named it,
whichever ask gave it. The two other sides compare it with what each ask before named.

**A message generated twice is one notification of two copies.** Two client sides generated from one
`.proto` hold two types of one message, two schemas on the TypeScript side, and each is given the
notification of its own. The copies share what is the subscription's: its call, its window and its
credit, its state and its failures, its callbacks in the order they registered, and what the router
holds. Each copy keeps its codecs.

A copy is its codecs. Two that Bead makes of one message are the same: the C# side tells them by their type,
the Rust side by theirs and by their message's descriptor pool, and the TypeScript side by their schema.
**A codec that an application writes is told by its identity.** Two of one type may each hold another form or
another check, which nothing outside of them can compare. It is the same codec as:

- On the TypeScript side, a serializer that is the same object, or a plain one that holds the same functions,
  as two client sides of one descriptor make.
- On the C# side, a serializer that is the same object. A struct is boxed into another object each time it is
  given, unless a variable of its interface holds it: make it a class. For a service client, whose descriptors hold a codec
  for each payload, a codec that is the same object, or one that `PayloadCodecs.Of` made of equal functions:
  two delegates of one method on one target are equal. An `Equals` that a codec defines is never called.
- On the Rust side, where a codec is given by value, one held in the same `Arc`, or one of the same type that
  holds nothing, as `struct Celsius;` does. A clone of any other is another codec. A descriptor hands each
  client side a clone of its codecs, so there each side reads for itself, unless an `Arc` holds them, an open
  row of the [matrix](../support.md). An `Arc` made anew at each ask is another codec, also around a type that
  holds nothing.

Each of the three codecs counts. Two asks that share the codec of the notifications and give two for the request are
two copies, so that codec reads each notification twice.

A codec that an application writes in place is another at each ask. Two are not: on the Rust side, one whose
type holds nothing, and on the C# side, one that `PayloadCodecs.Of` makes of lambdas that capture nothing, where
the compiler makes those once. Each ask is then a copy, which reads for itself, and on the TypeScript and C#
sides gives another handle. Code that subscribes again when its handle changes does so at each ask, and misses
what is sent between two subscriptions when it leaves the first before it joins the second. Kept outside of what
asks, the codec is one copy. One copy for all would lose, with no error, what the second codec writes, reads or
checks: a field that a later version of a contract written by hand adds, say.

**One codec writes a request, and reads its answer and the notifications**, since a server can notify in the
form that it was asked in. That codec is the one of the ask that subscribes. A copy joins the
subscription where its own codec writes the same request, or where its registration says to. It gets what
the other's request has the server send, and reads it by its own codec:

- What its codec refuses, its callbacks do not hear. The router reports it, a `PAYLOAD_UNDECODABLE` with the
  codec's reason, once a notification and a copy. As any report, it is heard by those who listen to the
  router's errors, and the registration itself has succeeded.
- What its codec reads, its callbacks hear, as that codec reads it. Bead cannot tell that another form was
  meant, and reports nothing. Two codecs that write the request in two forms are two requests, and the
  second is refused as said below. Where only the forms of the notification differ, each refuses the other's,
  or takes a client of its own.

This holds until the subscription ends. When the callbacks of the copy that subscribed have left and one of
another copy stays, no request goes for it, and the server goes on in the form it was asked in. A copy that does
not read that form hears nothing more until its own callbacks have left too, or the connection is lost, and one
registers again.

**The rules that judge a request and the `unsubscribe` belong to the ask, on the three sides.** Asked for
again by the same codecs with others, a notification gives another handle of the same copy. When that
handle subscribes, its request is judged by the rules of that ask, stopping at the first violation where
that ask says so, and the subscription is left by the `unsubscribe` of that ask, given its call id and its
answer, whichever callback leaves last. When it joins a subscription, no request goes and nothing is
judged. A registration that joins a request fails as that request does. Where the rules of the side that asked
refuse it, one whose own payload would pass fails too. A notification is still read once a copy.

An ask of the same codecs, rules and `unsubscribe` gives the same handle on the TypeScript and C# sides. A
`validate` or an `unsubscribe` written in place gives another at each ask, and code that subscribes again when its
handle changes pays for it as said above. The TypeScript side compares the functions, and the C# side the
delegates: two of one method on one target are equal. On the Rust side, each ask gives a handle of its own, a
value that nothing compares. The TypeScript and C# sides hold their handles by weak references, all but the first,
and a callback holds the one it was registered on, so a function written in place is let go of with its handle.
Both compare all that a handle keeps: left out, the first rules would apply until the collector ran, and the later
ones from then on.

On the C# side, only a service client's options give rules. A serializer written by hand states none. If its
`Encode` checks the value, that check runs at each registration, which writes its request to compare it.

Where several copies read a notification on the TypeScript side, each reads bytes of its own. A codec there
can write in the bytes it is given, or transfer them to a worker. On the two other sides it cannot.

A copy that nothing holds any more is let go of, on the Rust side as another is asked for, on the TypeScript and
C# sides by the collector. A notification then keeps the copies that a side or a callback holds, the first one
and the one that subscribed last, and on the Rust side the one just asked for. The C# side also keeps the types
that it was asked for with, for as long as its manager lives, so that what it refuses never waits on the
collector. A program that unloads the assembly of its generated types, then loads it again over one client,
keeps each of those assemblies in memory until that client is disposed of, an open row of the
[matrix](../support.md).

- The first callback registered on any handle subscribes for them all, by its copy's codecs and its handle's
  rules. That copy reads the answer, and the handle's `unsubscribe` is given it when the last callback of all of
  them leaves. One that throws, or panics on the Rust side, fails that leave alone: the router lets go of the
  notification and cancels its call, and the next registration asks anew.
  The first is the first made, also while the last callback of a subscription leaves: its request waits
  for the leave, and a later registration waits on it.
- A registration of the same request joins the subscription, whichever copy it is made on and whatever its
  other options. One whose request differs is refused with an error of the client's own, which names the
  notification, with nothing sent and before its callback listens. The subscription goes on. The caller
  leaves it first, takes a client of its own, or joins it as it is with `joinExisting`. With no subscription,
  a registration that gives `joinExisting` asks for its own request.
- Two requests are the same when they are written to the same bytes, the entries of each protobuf map put
  in one order. Protobuf has no canonical form across languages and versions. One client writes both
  requests here, and the order of a map is what one codec leaves open between two writings of a value. Each
  request is put in order by the codec that wrote it, and only when the bytes differ at the same length. The
  generated messages' own equality is not used: the C# library's calls an optional field left unset and one
  set to 0 equal, and a server tells them apart. A codec that writes one value in two ways has its second
  registration refused, never joined.
- The request is written, judged by its rules and copied for the trace as the registration is made, and that is
  what goes. The caller may change its value while the registration waits for its turn.
- The request's message alone is compared. A subscription made by hand has a request that the notification
  does not know, so a registration over it is refused unless it gives `joinExisting`. When the application
  lets go of the notification by hand while callbacks are registered, a different request subscribes without
  them, since they asked for the subscription that ended. The same request keeps them.
- A drop, with the connection or by the server, ends what it finds under way: a registration it finds
  waiting asks for nothing and fails, and one made after it asks for itself, once the request under way
  has settled. Joined to that request, it would be told that it is registered, with nothing held.
  A router sends nothing for a notification that it no longer holds as the request has its turn. On the C# and
  Rust sides that turn always comes later than the call, and on the TypeScript side it does for a call made
  within one of the router's listeners. On the Rust side, the call then fails as disconnected and counts
  `closed`: dropped with its connection, it is one race with a close (debugging 9.7), and ended by its server it
  fails the same way. The C# and TypeScript sides refuse it as a programmer's error, and count nothing, an open
  row of the [matrix](../support.md). A call made once the application let go of the notification by hand is a
  programmer's error on the three sides (debugging 9.3). When the application lets go of it right behind the
  call, the call goes and is then cancelled on the C# and TypeScript sides. On the Rust side, where a leave takes
  effect as it is asked, the call fails as disconnected and nothing goes, another open row. A
  registration dropped as it was about to ask then fails as disconnected, and a refusal of its server's
  stays what it fails with. On the C# side, one whose own codec throws an `InvalidOperationException` as
  its connection goes also fails as disconnected, and the next registration shows that error. The wait for
  a leave is outside of a registration's timeout and signal, and a new connection does not end it: an
  `unsubscribe` that never settles holds back every registration after.
  A registration that waits on the first fails as the first does, also when the first's own caller
  cancelled it, and the next one asks anew. A different request made before a cancelled one has settled is
  refused, so its caller waits for the first registration to settle, then registers.
- A notification is read once by each copy that has a callback registered, and settles once every
  callback has. A paced subscription is credited for it once then (spec 11.11). The callbacks called are
  those registered once it is read and traced, so one taken away by then does not hear it. One
  registered by then hears it when its copy read it. The first callback of a copy, registered while
  another copy reads, hears the next notification. A notification that comes while the last callback
  leaves is read by the copy that subscribed, and no callback hears it: one registered meanwhile hears
  the subscription it asks for, and nothing of the one left. On the C# side, callbacks run apart from the
  router's turns, so a notification can still wait to be heard once its subscription has ended. It is
  heard by the callbacks of that subscription, one whose registration fails for that end among them: each
  subscription is an object, which has its callbacks and what its router binds. Nobody else hears it, but for a
  callback registered as another notification is told dropped, before its own is, or registered once the
  application had the router let go of the notification with `UnregisterNotification`: both are in an open row of
  the [matrix](../support.md). A router written by hand calls the notification, and what it triggers is
  for the subscription asked for last.
- A copy that does not read a notification leaves the others to hear it. Its `PAYLOAD_UNDECODABLE` is
  reported, once a copy (spec 17.2), and the notification has one `debug` step (debugging 4.2).
- A program with one copy reads each notification once. Heard by one callback, it allocates 472 bytes on
  the C# side, a pin of its tests. On the Rust side it took 10 allocations and 345 bytes over a text of
  32, with nobody listening to `debug`: the value is cloned for a trace only when somebody does. On the
  TypeScript side, on Node 26.15 and its payload's reading apart, it took 14 allocations and 969 bytes. A
  notification that two copies read took 33 allocations and 2,453 bytes, each copy's bytes among them.
- On the TypeScript side, an ask that writes a function in place is compared with each handle that the
  collector has not taken yet, which can be many more than are held. Right after a collection it took 10 µs
  with ten held, 20 with a hundred and 120 to 140 with a thousand, against 3 for an ask that writes nothing
  in place. With 200 held, and each asked for again every 16 ms, up to 5,000 were compared, and 200 asks
  took 20 to 28 ms, against 0.1 ms for asks that write nothing in place. The C# side compares in the same way,
  under its manager's lock. With no collection in between, 1,000 asks that each write an `Unsubscribe` in place took
  42 to 53 ms, and 10,000 took 4.1 to 4.5 s, against 11 to 14 ms for 10,000 that keep it outside. An ask that writes
  its serializer in place is compared with each copy in the same way: 1,000 took 40 ms and 10,000 took 1.2 s with
  no collection in between, and 0.4 s with one every 1,000. The Rust side holds only the copies in use, and 10,000 took
  34 ms.
- Its router holds one of the handles, the first, and takes any other for it, on the C# and TypeScript
  sides by asking the handle what is held, on the Rust side by `as_like`.

The copies are of one revision. A notification asked for again at another is refused on the three
sides, as any other difference of its procedure is, and spec 16.7 recommends that a side declare a
service at one revision for as long as it runs. Two packages generated from two releases of a contract
take a client each.

The message's name is read from the codec, and is internal: on the C# side an interface its proto
codec implements, on the Rust side a member of `PayloadCodec` hidden from its documentation. A second
hidden member tells two `DynamicCodec` of one message over two descriptor pools apart: they are one
Rust type, and each writes a message of its own pool alone, so each has a copy. On the C# side a
service client's notifications name their messages. A notification asked of the service manager takes a
serializer, which hides its codecs, so it is told by its types and a second copy is refused, an open row
of the [matrix](../support.md). The Rust side's `NotificationDependencies` holds its three codecs, and
the TypeScript side's functions carry their mark.

**The C# side has a server's interface, `IClient` and `IClient<TTransport>`.**

```csharp
/// <summary>A server of Bead, whatever its sessions hold: its layers, its admissions, and what it holds.</summary>
public interface IBeadServer : IAsyncDisposable
{
    IServerTransport Transport { get; }
    RouterServer Router { get; }
    IServiceManagerServer Services { get; }
    BeforeRequest RequireSession { get; }
    BeforeRequest RequireCredential { get; }
    BeforeRequest ShareLegBSession { get; }
    Task<ServerGauges> Gauges();
    Task<Health> Health();
}

/// <summary>A server of Bead, with its sessions.</summary>
public interface IBeadServer<TData> : IBeadServer
{
    SessionManager<TData> Sessions { get; }
}

/// <summary>A client of Bead: its layers, and what every client's transport does but connect.</summary>
public interface IClient : IAsyncDisposable
{
    RouterClient Router { get; }
    IServiceManagerClient Services { get; }
    Task Disconnect(TransportClientDisconnectOptions? options = null);
    Task Reconnect(TransportClientReconnectOptions? options = null);
}

/// <summary>A client over a transport it names: ClientExtensions.Connect connects it, with that transport's own options.</summary>
public interface IClient<out TTransport> : IClient
    where TTransport : IClientTransport
{
    TTransport Transport { get; }
}
```

`Server<TData>`, `WebSocketServer<TData>` and `HttpServer<TData>` implement `IBeadServer<TData>`, the
last two holding `RequireCredential` and `ShareLegBSession` and giving their transport by an explicit
implementation. `Client<TTransport>` implements `IClient<TTransport>`, `WebSocketClient` implements
`IClient<WebSocketTransportClient>` and `BeadHttpClient` implements `IClient<HttpTransportClient>`.
The four interfaces live in `Bead.Core`. Each class
gives its services by its side's interface, its own `Services` property too: `Server<TData>`,
`WebSocketServer<TData>` and `HttpServer<TData>` an `IServiceManagerServer`, `Client<TTransport>`,
`WebSocketClient` and `BeadHttpClient` an `IServiceManagerClient`.

**A side's services are typed by its side.** A client's carry the manager's `isDebugging`, its three
events, `debug`, `deprecated` and `dropped`, and a client's three makers, `getRequest`,
`getNotification` and `getCommandResolver`; a server's carry `isDebugging`, `debug` and
`deprecated`, and a server's three makers, `getCommand`, `getRequestResolver` and
`getNotificationResolver`. The other side's maker does not compile. The facades hand them out:
`IClient.services`, `IClient.Services` and `Client::services()` a client's; `IServer.services`,
`IBeadServer.Services`, `Server<TData>.Services` and `Server::services()` a server's. The
untyped manager keeps all six makers and refuses the other side's as it is made:
`createServiceManager(router)`, `new ServiceManager(IRouterLike)`,
`ServiceManager::new(ServiceRouter)`, which the fakes, the fixtures and the conformance players
build.

```ts
/**
 * A client's services, on a client's router (spec 16.11): the requests and notifications it makes
 * of its server, and the resolvers of the commands it answers; a server's makers are none of its own.
 */
export interface IServiceManagerClient<Handle extends string = ConnectionHandle> {
  readonly isDebugging: boolean;
  // events, off, on and once, over SERVICE_MANAGER_EVENTS
  // getNotification, getCommandResolver and getRequest
}

/**
 * A server's services, on a server's router (spec 16.11): the commands it makes of a client, and the
 * resolvers of the requests and notifications it answers; a client's makers are none of its own,
 * and no notification of its own is dropped.
 */
export interface IServiceManagerServer<Handle extends string = ConnectionHandle> {
  readonly isDebugging: boolean;
  on<K extends Exclude<SERVICE_MANAGER_EVENTS, 'dropped'>>(
    event: K,
    listener: EmitterListener<ServiceManagerEventMap[K]>
  ): this;
  // events, off and once alike
  // getNotificationResolver, getCommand and getRequestResolver
}

/**
 * The resolvers and requesters of the services on one router whose side its type does not name:
 * both sides' makers, each refused on the other side's router as it is made.
 */
export interface IServiceManager<Handle extends string = ConnectionHandle>
  extends IServiceManagerClient<Handle>, IServiceManagerServer<Handle> {
  // the four event members again, over SERVICE_MANAGER_EVENTS: two bases whose `on` differ are TS2320
}

// IClient.services: IServiceManagerClient<RouterClientConnectionHandle>
// IServer.services: IServiceManagerServer<TransportServerConnectionHandle>
```

The server's four event members take `Exclude<SERVICE_MANAGER_EVENTS, 'dropped'>` written inline: a
named alias would be a public name no other side has. `createServiceManager` keeps its signature,
and its result is assignable to either type, as `Array<T>` is to `ReadonlyArray<T>`; `on(…)` gives
the narrowed type back. No factory per side: it would build the same object, which still carries six
makers at run time, so a JavaScript caller, or a cast, meets the refusal as made in its words, never
"is not a function".

```csharp
// ! the one manager implements both sides' interfaces, so a type test or a cast between them proves
// no router's side; each maker's refusal as it is made holds past it
/// <summary>A client's services, on a client's router (spec 16.11): what IClient.Services gives.</summary>
public interface IServiceManagerClient
{
    event Action<Procedure, Failure?>? Dropped;
    event Action<Exception?, DebugEvent>? Debug;
    event Action<Procedure>? Deprecated;
    bool IsDebugging { get; }
    // GetNotification, GetRequest and GetCommandResolver, each as ServiceManager's

    // ! internal, so the one manager alone implements this interface: no other assembly can, and a
    // member the manager gains breaks no implementer
    internal ServiceManager Manager { get; }
}

/// <summary>A server's services, on a server's router (spec 16.11): what IBeadServer.Services gives.</summary>
public interface IServiceManagerServer
{
    event Action<Exception?, DebugEvent>? Debug;
    event Action<Procedure>? Deprecated;
    bool IsDebugging { get; }
    // GetCommand, GetRequestResolver and GetNotificationResolver, each as ServiceManager's
    internal ServiceManager Manager { get; }
}

public sealed partial class ServiceManager : IServiceManagerClient, IServiceManagerServer
{
    // its own surface unchanged; Manager explicit on both, returning this
}
```

The interfaces are sealed by an internal member, as the Rust newtype holds its manager
crate-private, so a member the manager gains breaks no implementer: a type of another
assembly cannot implement it (CS9044, C# 8's interface member accessibility), which removes the
Framework Design Guidelines' versioning cost of a public interface. It follows
[0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md), interfaces and composition, and
the BCL's `IReadOnlyList<T>` over `List<T>`. The service layer reaches the manager beneath through
it, `client.Services.Manager` and `server.Services.Manager`, so `IDescribedProcedure`,
`RequesterJudging` and `RequestJudge<TRequest>` read the bound and the side of the manager's own
router at each judging, as the TypeScript and Rust sides do. An `IClient` or an `IBeadServer`
written elsewhere — a test's fixture, the bench's `MemoryClient`, the interop's — builds
`new ServiceManager(router)` and types its property by the interface.

```rust
/// A client's services, over a client's router (spec 16.11).
#[derive(Debug, Clone)]
pub struct ServiceManagerClient {
    // ! the crate's alone: a test that hears both sides alike reaches the one manager beneath
    pub(crate) manager: ServiceManager,
}

impl ServiceManagerClient {
    // pub(crate) fn new(router: RouterClient, options: &ServiceManagerOptions)
    //     -> Result<Self, ProgrammerError>, built by `Client` alone
    // on_debug, on_deprecated, on_dropped, off and is_debugging, each forwarded
    // get_request, get_notification and get_command_resolver, each forwarded
}

/// A server's services, over a server's router (spec 16.11).
#[derive(Debug, Clone)]
pub struct ServiceManagerServer {
    pub(crate) manager: ServiceManager,
}

impl ServiceManagerServer {
    // pub(crate) fn new(router: RouterServer, options: &ServiceManagerOptions)
    //     -> Result<Self, ProgrammerError>, built by `Server` alone
    // on_debug, on_deprecated, off and is_debugging, each forwarded
    // get_command, get_request_resolver and get_notification_resolver, each forwarded
}

// Client::services(&self) -> &ServiceManagerClient, a const fn
// Server::services(&self) -> &ServiceManagerServer
```

Each forwarder keeps the bounds and the `# Errors` of the manager's member, less the side's error,
and its doc is one line that points to it. The constructors are the crate's: the router's type is
the side, so no refusal at construction exists to write, and a public `new` would fix a signature
that `ServiceRouter`'s variant over a trait, which is ahead, may want to change. The server's
options, `closeConnection` and `closeOnTimeout`, are members of neither type: they are given where
the manager is built. `ServiceManager::router()` stays on the untyped manager alone. Each type's
doc holds one example that compiles, `client.services().get_request(…)` and
`server.services().get_command(…)`.

**The TypeScript side's service layer is one entry**, `"./service": "./src/service/service.ts"` in
`package.json`'s `exports`: `createServiceServer`, `createServiceClient`, `requestOf`, `commandOf`,
`definersOf`, `failuresOf`, `payloadCodecOf`, `PAYLOAD_CODECS`, `ProcedureKind`,
`GENERATED_CODE_SUPPORTS_VERSION_8` and `_11` to `_14`, the violations' `violationsOf`,
`violationsDetailOf`, `wordsOf` and `detailBoundOf`, `FailureError`, `ProgrammerError`,
`errorLineOf`, `escapedOf`, `reporterOf`, `attachReporter`, and their types. A generated service's
file imports nothing else of Bead's but `./proto`'s codec and validators, where it binds `proto`
([0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md));
a route table, `bead_http.ts`, imports `./transcoding`
([0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)).

**Generated code names the contract it needs.** `GENERATED_CODE_SUPPORTS_VERSION_11` to
`_14` in `./service`, each `true`; `GeneratedCode.SupportsVersion11` to `SupportsVersion14`, each a
`const bool` on a static class in `Bead.Core`; `bead::GENERATED_CODE_SUPPORTS_VERSION_12` to `_14`, `bool`
constants `true` in the Rust core, which answer for `bead-protobuf`'s calls too
([0051](0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md)):
one number a contract, every side's, moved together, as gRPC-Go's is its package's; and, for a
route table, `GENERATED_CODE_SUPPORTS_VERSION_5` in `./transcoding` (`src/transcoding/routes.ts`)
and `GeneratedCode.SupportsVersion5` beside it, and `bead::GENERATED_CODE_SUPPORTS_VERSION_5` under
the Rust core's feature `gateway`
([0052](0052-the-rust-sides-gateway-is-a-feature-of-its-core-its-json-mapping-a-feature-of-its-proto-codec-and-a-head-never-holds-a-stream.md)).
A generated file names the highest it needs: in TypeScript `void GENERATED_CODE_SUPPORTS_VERSION_11;`,
in C# a private constant of its runtime's, `SupportsVersion11` say, and in Rust
`const _: bool = ::bead::GENERATED_CODE_SUPPORTS_VERSION_12;`, which fails with E0425 where the
runtime lacks it. The
counter moves only when generated code needs something the runtime did not have: 2 for the layer's
options typed by the service, `IServiceClientOptions` and the client side's Bead client apart on the
TypeScript side, `IServiceAdmissions<TService>`, `IServiceWindows<TService>`,
`ServiceServerOptions<TService>`, `ServiceClientOptions<TService>` and the client side's three
parameters on the C# side; 3 for the check of a `proto` payload's records, `checkProtoRecords` and
`ProtoRecords.Check`
([0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md));
4 for the validators of a request's rules, `validatorOf` and `Validators.Of`
([0035](0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md)); 5
for what a route table names, `routeOf` and the transcoding layer that reads it on the TypeScript
side, `HttpRoute`, `HttpRouteTemplate` and `HttpPayload` on the C# side
([0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md));
6 for the runtime codec of a schema, `protoCodecOf` and `ProtoCodecs.Of`
([0042](0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md));
7 for what a server's notifiers and a catalogue are typed by: on the C# side `Notifier<TNotification>`,
and on the TypeScript side a catalogue of two parameters, `failuresOf(serviceId, codes)`; 8 for the
procedures a server's transports take, `SERVED_PROCEDURES` in `bead_served.ts` and `ServedProcedures`
in `BeadServed.cs`, which hand each transport its `procedures`
([0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md));
9 for the wiring, `bead_wiring.ts`, `BeadWiring.cs` and `bead_wiring.rs`, which calls the transports'
factories and their option types, and, on the TypeScript side, for `ServiceCommandResolvers`, a
client's record of its commands' resolvers
([0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md));
10 for a client's dispose that disposes its transport after its router and, on the Rust side, gives
the transport's failure, which the Rust wiring's stop gathers
([0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md)); 11 for a
call that takes its options beside its payload, a service's server with no session type, the helpers
that name a connection with the types of what they give, and the names a wiring calls, a
participant's `client` and `server` and, on the C# and Rust sides, `JoinedTransportServer`; on the
TypeScript side, for `definersOf` and `ServiceDefiners`, which a service's file calls, and for a
server transport that needs neither `createServer` nor `WebSocketServer`; 12 for a client typed by its
transport and connected through itself: on the C# side `IClient<TTransport>`, which
`Client<TTransport>` implements, and `ClientExtensions.Connect`; on the Rust side `Client<T>` and its
`connect`
([0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md));
13 for an admission of several rules, `allOf` on the TypeScript side, `AdmissionRule.AllOf` and
`AdmissionRule::AllOf` with `ListedAdmissionRule` on the C# and Rust sides, which an older runtime does
not compile; 14 for the reports of a program's parts, `reporterOf` and `attachReporter`, which a wiring
gives its `report` ([0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)).

A service's file names 11 on the TypeScript and C# sides, and 12 on the Rust side, whose client class
takes a `Client<T>`; on every side it names 13 where a procedure it writes is admitted by several
rules, and a cut without one keeps the lower number. The wiring names 14 on every side. On
every side the file of the procedures a server's transports take names 8, and a route table 5. A
number is every side's, so the TypeScript and C# runtimes hold 12, though no file generated for them
names it.
The Rust runtime does not hold 11: a wiring written under it connects its client in a way the runtime
no longer has. An older constant stays while the runtime still serves the
code that names it: before 1.0.0, it goes once the code that names it no longer conforms through the
runtime, and from 1.0.0 it stays for the whole major. The TypeScript and C# runtimes hold 5, 8,
11, 12, 13 and 14, and the Rust runtime 8, 12, 13 and 14, and 5 under its core's feature `gateway`: a route
table calls no codec, and a list of procedures is data. They hold none of the others: code
that names 6, 7, 9 or 10
makes a call in two, or names a type, a function or an option that is gone; code that names 4 judges
no required field, code that names 3 judges no request by its rules, and code that names 2 reads a
`proto` payload unchecked. A file of a later beadc, built against a runtime that lacks its constant,
fails on the counter (TS2724, CS0117, E0425), not on a signature.

**Where it lives.** The TypeScript side: `src/service/` — `service.ts` the entry,
`service/server.ts`, `service/client.ts`, `descriptors.ts`, `definers.ts`, `failures.ts`,
`generated-code.ts`, a test file each in `src/service/__tests__/`; the codecs stay in
`envelope/payloads.ts`, with `payloadCodecOf` beside them; `ProcedureKind` in
`envelope/constants.ts`; `ISubscriber`, `Recipients`, `ICommandRequester`, `ICommand`,
`INotifier`, `ICommandOptions` and `IRegistrationOptions` in `router/types.ts`, with
`IServiceManagerClient` and `IServiceManagerServer`, which `./service-manager` exports;
`checkProcedureKind` in `service/identity.ts`, run by each router. The C# side, in
`Bead.Core`: `ServiceServer.cs`, `ServiceClient.cs`, `ServiceProcedures.cs` (the descriptors,
`ProcedureBindings`, `AdmissionRule`, `AdmissionHook`), `FailureCatalogue.cs` (with
`IApplicationFailure`, `NoFailure`, `AdmissionFailure`), `PayloadCodecs.cs` (public, over the
internal `Payloads`), `GeneratedCode.cs`, `IBeadServer.cs`, `IClient.cs`,
`ClientExtensions.cs`, `IServiceManagerClient.cs`, `IServiceManagerServer.cs`;
`ProcedureKind` in `RouterTypes.cs`,
`Subscriber`, `NotifyRequest`, `Recipients` and `CommandRequester` beside `NotifyOptions`, the
kind's check in `Identity.cs`, run by the core and each router. The Rust side: the two newtypes in
`service/manager.rs`, with `CommandRequester`, `Command`, `Notifier`, `resolver_of` and
`ResolverCall`, and `Recipients` in `router/types.rs`. beadc gives a service named `ServiceManager`
these Rust names; they join nothing, since Rust's generated classes name every runtime type by its
path, `::bead::…`
([0051](0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md)).

**The rule has its gate** ([0006](0006-a-rule-has-its-gate.md)): `spec/identities.json`'s group of
procedure kinds, played the six ways on every side; the test of `service-manager.test.ts` that holds
a callable's members; the twin tests of the feature row "The service layer"; the twins that type a
side's services, in `service-manager.test.ts`
`types a client's services and a server's by their side, each without the other's makers`, its C#
and Rust twins named alike: the TypeScript one's seven
`@ts-expect-error` lines and its key-set over the facades' own property types, the C# one's
reflection over the two interfaces, their seal and the facades' property types, and the Rust one's
consumer half, which compiles a consumer against the built library through
`testing::surface::Consumer` and asserts each refusal by its code and its message; the interop's
two banned types, `T:Bead.IServiceManagerClient` and `T:Bead.IServiceManagerServer`, beside
`T:Bead.ServiceManager`; `yarn check` and `dotnet format`/`dotnet test` over the layer's code.

## Consequences

**What a peer receives is the protocol's alone.** The layer adds no envelope, no code and no
conversation; what it adds is what a side refuses as it is built: two procedures of one list at one
address, of two service ids or of one name, a procedure declared against its kind, a notification
asked for again at another window.

**On the TypeScript side, a member joining `IProcedure` must not be named as a function's member**
(`call`, `apply`, `bind`, `name`, `length`): the runtime merges the procedure into the callable it
hands out, whose own member would shadow the platform's, or be read through the prototype where the
procedure states none. A test of `service-manager.test.ts` holds it, over every member of a full
`IProcedure`; `name` alone is set on purpose, to the procedure's name. The C# side merges no
procedure into a delegate, a platform row of the matrix.

**On the TypeScript side, the layer's mapped types iterate `keyof S` and filter it**, so that a
descriptor's `@deprecated` reaches each member mapped from it: a requester, a notification, a
window's key, a command, a notifier and a resolver's key, each reported where it is used
by `no-deprecated`, typescript-eslint's and oxlint's; a test of `service/__tests__/client.test.ts` and one of
`service/__tests__/server.test.ts`, named alike, hold it.

**A typed manager proves its router's side on the Rust side alone.** On the TypeScript and C#
sides it narrows one object, as `ReadonlyArray<T>` and `IReadOnlyList<T>` do, so a cast, or an
`IClient` an application writes over a manager of the other side, reaches the refusal as made; in
C#, `services is IServiceManagerServer` holds for every manager. On the Rust side the newtype holds
no other maker, and only the facade builds it. The difference is an open row of the matrix, "A
manager typed by its side, as proof of its router's side", which a wrapper per side, refused at
construction, closes on the TypeScript and C# sides, by a round of its own. A member joining the
manager joins its side's type, or both where every side emits or uses it.

**The Rust side** plays the `procedureKinds` group the six ways (`bead/tests/identities.rs`), and
the `proto` rows as [0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md)
says; **each language after it** plays them alike.

## Ahead

- A Rust `ServiceRouter` over a trait so an application can supply its own router.
- A C# service manager that releases the types of copies it no longer holds, and their assemblies.
- Two client sides of one Rust descriptor that read a notification once, whatever codec it holds.

## The Tenth Man

The draft met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)), at
xhigh effort, on every name of the surface, the `proto` rows and their schema, the filter's shape,
the window's refusal and the procedure's kind. Each claim was verified before its answer; the user
chose where it asked, each way as the revised draft recommended, and added room for a validator. The
name of the procedure's kind met it on its own, at xhigh effort: the table's last ten rows. The
draft's rows on `proto`, the section, the nesting bound and the writer's clause, are
[0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md)'s, which keeps them.
The contract 9 and a client's record of its commands' resolvers met it in
[0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)'s
round, which that record keeps. A service's set of resolvers and the definers' names met it in the
[four rounds](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md#the-round-on-what-an-application-writes-by-hand)
that close the same section there: U2, U3, U14, V7 and V8. The draft's other objections, each with its answer:

| Objection                                                                                                                                                                                                                                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The service manager checks the type by the accessor's name, yet Bead types a call by the router's side, so `getRequest` on a server passes; the check belongs where 0017 put identity, at the router; "no peer sees it" is no reason against a file | Accepted: verified in `spec/debugging.md` 8.2, the metrics registry and both routers' `declareRequester`. Each router checks the procedure's kind at its declaration, by the ways of `spec/identities.json`, before registering anything; the manager adds the side, before them, as 0017's paragraph orders it. The reason joins 16.10 and the file, the user's choice                                                                                                                                                                                                                                                                                      |
| "The procedure's type is the trace's type" is false: the trace's `type` takes `notification` and types a step; two optional members bring back a state the builder's `oneof` made impossible, then refuse it at run time                            | Accepted: verified in `spec/debugging.md` 4.1, `DebugType` on both sides, the service manager's trace of a notification, and `IDebugEvent` laid out flat. One optional member, `procedureKind`, `request`, `notifies` or `command`: the `oneof`'s two members and the plain request it means unset, since an absent member on a hand-written procedure checks nothing. No state is refused. The blueprint follows                                                                                                                                                                                                                                            |
| `createAPIServer`, `ApiServer<TApi, TData>` and their peers bring an abbreviation into Bead's names, for a layer that serves one service, and take the word the builder leaves to a per-package aggregate                                           | Accepted: verified, no name under `implementations/*/src` holds _API_, and 0003 lists the words it owns. The layer is named after a service — `createServiceServer`, `ServiceServer<TService, TData>`, `IServiceProcedure<TService>`, `./service` — the user's choice against _API_ with 0003 amended                                                                                                                                                                                                                                                                                                                                                        |
| The C# `Subscriber`, a positional record struct, breaks every filter that deconstructs it, matches it by position or constructs it the day a member joins, which is item 7's only reason; and `SubscriptionPlace` stays beside it                   | Accepted: the probe gives CS8129, CS8130 and CS7036; a `readonly record struct` of `init` properties builds clean under the repository's gates with a third member against the same filters. `Subscriber` replaces the internal `SubscriptionPlace`                                                                                                                                                                                                                                                                                                                                                                                                          |
| `JsonValue` both ways is neither sound nor complete against 17.7, refuses an interface-typed value the house style writes, and its break is of nothing public                                                                                       | Accepted: re-run, the type takes `NaN`, an infinity and a lone surrogate and refuses an interface-typed value (TS2322). `JsonValue` read, `unknown` written; 17.7's refusals stay at run time. The Consequences drop the break, and the interop's casts are not moved                                                                                                                                                                                                                                                                                                                                                                                        |
| A constant per release binds a public name to a number git-flow gives at the release branch, needs CA1707 overruled, and gives the product's version a name the runtime holds; 0008 refused "nothing is published"                                  | Accepted: a counter of the contract with generated code, as gRPC-Go's `SupportPackageIsVersion9` (its doc read on pkg.go.dev), `GENERATED_CODE_SUPPORTS_VERSION_<n>` and `GeneratedCode.SupportsVersion<n>` at the number the Decision gives, CA1707 standing                                                                                                                                                                                                                                                                                                                                                                                                |
| The guard on `IRequest` refuses an async function that hands a requester on, a legitimate pattern the draft does not count                                                                                                                          | Accepted: reproduced (TS1058). The guard sits on the bound call alone, which still makes the forgotten call TS1320. What it leaves and costs is stated: `await procedure` goes to oxlint's `await-thenable`, and an async function returning a bound call is still TS1058. A later round gives a call one form, its options beside its payload, and no bound call is left (On the public API made simpler)                                                                                                                                                                                                                                                   |
| `IBoundRequest` and `IBoundRegistration` each give a word a second meaning; "requester" already names the outer object; the C# renames are breaks the Consequences omit                                                                             | Accepted in part: verified in the shared types, the C# `Registrar`, 0003 and `spec/debugging.md`. The bound call is named after the call it makes, `IBoundCall` and `BoundCall<TResponse>`, the C# rename a break, the user's choice; `Registrar` already names neither a registration nor a request, so it stays, and the TypeScript side gains `IRegistrar`. Refused in part: _bound call_ is no exact fit either, since the object makes a call rather than being one; the record says so, and no name found fits better. A later round gives a call one form, its options beside its payload, and no bound call is left (On the public API made simpler) |
| The run-time report of an unlisted code guards a TypeScript cast, which the C# types make unreachable; `Failures` restates the class's members; the difference is a matrix row, not a twin test                                                     | Accepted: `ProcedureBindings` holds no `Failures`, and `IServiceProcedure` no `FailureCodes`, which nothing would read; the C# side checks nothing; a platform row names the TypeScript test `sends an unlisted code as written, and reports it`, as "A value a side's type cannot hold" does for a value                                                                                                                                                                                                                                                                                                                                                    |
| `IServer<TData>` takes ASP.NET Core's name in the very projects that call it, against 0003, with 0008's `HealthStatus` for precedent                                                                                                                | Accepted in part: the collision verified, arity keeping the compiler right and the reader not; `IBeadServer<TData>`, the user's choice, as 0003 has it for a new name. Refused, the precedent as stated: 0008 kept `HealthStatus` and qualified the builder's output with `global::Bead.`, "Nothing else is renamed"; it is a precedent for keeping a name already in the tree, which weighs for `IServer<TData>`, not against it                                                                                                                                                                                                                            |
| The test that refuses `callKind` refuses `procedureKind` too: a procedure of kind `command` answers envelopes of kind `REQUEST`, and the two kinds meet where a request is routed to its procedure                                                  | Accepted in part: verified in spec 9.1 and 16.11, `IRequestHeader` and `IProcedure` over one `IProcedureAddress`, and the router that finds a request's resolver by its header. 16.11, 0003, the constant's doc and the enum's summary say a procedure's kind is never its envelopes'. Refused, the symmetry: `callKind`'s disagreement is on one noun, the call, whose kind and type would differ on the same call; `procedureKind`'s is across two owners, each always written; and `callKind` gives _kind_ the same second owner. The user chose `procedureKind`                                                                                          |
| 0003's "bare, it is an envelope's" is false in the tree, and a general definition of _kind_ fits every enum, `DebugType` among them                                                                                                                 | Accepted: verified, and wider than raised: `spec/durations.json`'s place `kind`, the devtools record's `kind` and the C# `AdmissionKind` are bare too. 0003 gives no general definition: it names the procedure as _kind_'s second owner, and asks a kind be named with its owner where it sits in one structure beside an envelope's. The other bare kinds stay as they are, none beside an envelope's in one structure; the devtools record, [0015](0015-a-pages-client-announces-itself-to-a-devtools-hook.md)'s format, is the one a later round may take up                                                                                             |
| protobuf-es does not name this concept: its `kind` is generic, its `methodKind` the streaming axis; `oneof kind` puts three kinds on one rpc                                                                                                        | Accepted in part: verified in `@bufbuild/protobuf`'s descriptors. No standard names the axis. `oneof procedure_kind`, whose local name in protobuf-es is `procedureKind`. The streaming shape is another axis, a member of its own named the day Bead has streams, never a value of `procedureKind`; refused, naming that member now, for an axis Bead does not have                                                                                                                                                                                                                                                                                         |
| The prefix's stated reason is wrong, 0008 qualifying packages, namespaces and headers; the record's own pattern, `ProcedureKind? Kind`, has no C# trap                                                                                              | Accepted in part: the reason is objection 1's meeting. The request header and the procedure are siblings over one address, the header carrying `kind`, so `procedureKind` reads alone, as `procedureId` and `procedureName` do; `deprecation` and `maximumPayloadBytes`, which nothing sits beside, stay bare. Both options went to the user, who chose `procedureKind`; the C# property named as its type carries a `!` comment, since inside `Procedure` its name binds to the property                                                                                                                                                                    |
| The defect is understated: a procedure that states its kind under a function's member name overwrites the callable's method, and a test of a plain object does not cover the callable                                                               | Accepted: verified, a function given a member `call` by `Object.assign` throws `r.call is not a function`, and `r.apply` still answers. A test of `service-manager.test.ts` holds that a requester, a resolver and a notification carry their procedure's members as their own and keep a function's `call`, `apply` and `bind`, and that no member of a full `IProcedure` is a bare function's; a platform row of the matrix names it; the Consequences keep the constraint on a member to come                                                                                                                                                             |
| Sites are missed: `getNotification`'s doc, and `spec/interop-service.json`                                                                                                                                                                          | Accepted: `getNotification`'s doc says kind, and the interop's procedures take theirs in `spec/interop-blueprint.json`, where `interop-service.json`'s `offeredBy` and `notifies` gave none ([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)'s second round)                                                                                                                                                                                                                                                                                                                                                    |
| Item 1's reason, the mirror of the builder's `oneof`, does not hold with `oneof kind`                                                                                                                                                               | Accepted: `oneof procedure_kind`, the mirror held letter for letter in the front end, the blueprint and the runtime; item 1 keeps its reason, with 0003 and a function's members added                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `callKind`'s first refusal is untrue: a kind of call is 0003's one sense of _call_                                                                                                                                                                  | Accepted: `callKind` is refused on the trace's _type of call_ alone (`spec/debugging.md` 4.1): a call to a procedure that notifies is traced `request`, while its `callKind` would say `notifies`, two classifiers of one noun that disagree on the same call                                                                                                                                                                                                                                                                                                                                                                                                |
| The values freeze with the name: `request` has three extents, two of them called kinds                                                                                                                                                              | Accepted in part: verified in spec 3.1, 9.1 and 16.11 and `spec/debugging.md` 4.1, the values unreleased. The user kept them, the `oneof`'s members and its unset meaning, and 16.11 and 0003 write the extents. Refused, renaming the plain value: no word says "a request answered, nothing more" better than `request`                                                                                                                                                                                                                                                                                                                                    |
| `against its kind` reads as an envelope's in the spec's files                                                                                                                                                                                       | Accepted in part: verified where the spec and its files say an envelope's kind. In 16.10 and `spec/identities.json` the subject is the declared procedure and no envelope is near, and 0003 does not read a bare kind as an envelope's. `against its procedure kind` went to the user, who chose `against its kind`                                                                                                                                                                                                                                                                                                                                          |

### On the options typed by the service

The service layer's options, typed by the service on both sides, met the Tenth Man
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at xhigh effort, on their form and
not on the choice to type them. Each claim was verified before its answer; the user chose where it
asked, each way as the revised design recommended. Its objections, each with its answer:

| Objection                                                                                                                                               | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The server's options have a required member yet are taken as optional, which [0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md) forbids | Accepted: as 0007 maps a union, the layer takes `(procedures)` and `(procedures, options)`, the options required in the one that takes them, and so does a generated server whose procedures name no hook; a server whose procedures name one takes `(options)` alone                                                                                                                                                                                          |
| Typing the options moves the contract with generated code, which nothing says                                                                           | Accepted: generated code needs types a runtime of contract 1 lacks, so the counter moves to 2 on both sides, `GENERATED_CODE_SUPPORTS_VERSION_2` and `GeneratedCode.SupportsVersion2`; 1 is dropped, since no runtime serves its code and no released generator wrote it; an older constant stays while the runtime serves its code, and from 1.0.0 for the whole major. Refused: redefining 1, which a runtime of contract 1, lacking those types, would pass |
| Taking the client's Bead client apart reverses 0007's answer, and its cost is weighed against the wrong baseline                                        | Accepted: the asymmetry was put to the user, keeping the client in the options costing the TypeScript side nothing released, and the user took the client apart, a parameter of its own on both layers and both generated clients; 0007's answer is revised, for the runtime client's practice (Connect-ES's `createClient(service, transport)`) and options optional on both sides                                                                            |
| A nullable required record of hooks lets a missing record compile, and two differences go unlisted                                                      | Accepted: `Admissions` is required and not nullable, a record of hooks is generated for every service, empty when none is named, and the differences left are listed: a layer given no options for a service that names a hook compiles in C#, and a hookless service's options name its empty hooks                                                                                                                                                           |
| A service written without beadc pays more than stated, and is a .NET consumer's only path                                                               | Accepted in part: the C# sketch and the changelog say that such a service writes its records, as the tests' do. Refused, the user's choice: a public record by name, a type on the C# side alone; the records keyed by name go, and one typed form holds on both sides                                                                                                                                                                                         |
| The generated code of the two sides shares no options name, and TypeScript can close the gap                                                            | Accepted: both sides generate `<Name>Admissions` and `<Name>Windows` for every service; TypeScript's `<Name>ServerOptions` and `<Name>ClientOptions` remain, which C# cannot alias                                                                                                                                                                                                                                                                             |
| `ByName` is a preposition, and a property that copies at each call                                                                                      | Accepted: `ToDictionary()`, a method named as the Framework Design Guidelines name a conversion; its explicit implementation keeps it off a record's surface                                                                                                                                                                                                                                                                                                   |
| C#'s new refusal checks the hooks in another order than the TypeScript side                                                                             | Accepted: each hook given is checked in turn, first that a procedure names it and then that it admits by a function, on both sides, and the twins assert which hook is named                                                                                                                                                                                                                                                                                   |
| The runtime's break is not the C# target's, and is a change of its own                                                                                  | Accepted, the user's choice: the runtime's break is a change apart from the C# target's, which keeps to the target                                                                                                                                                                                                                                                                                                                                             |

### On a codec's refusal and its bug

The change that has every side tell a codec's refusal, by its type, from its bug as it reads a
request: the refusal answered `PAYLOAD_UNDECODABLE`, the bug `PROCEDURE_FAILED` and reported. The
round met one dissenter, at xhigh effort, whose probes made a codec panic at every site of the Rust
side, poisoned one, and read what protobuf-es and `JSON.parse` throw. Each objection was accepted;
each, with the answer that holds:

| Objection                                                                                                                                                                                                                                                                                                                                                                                                       | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The draft's baseline is stale: the Rust side catches a codec's panic at every site and folds it into a refusal, so a request's is answered `PAYLOAD_UNDECODABLE` and reported nowhere (O1)                                                                                                                                                                                                                      | Accepted: the round weighs what each side does, the Rust side's caught panic among it, and keeps no silent `PAYLOAD_UNDECODABLE` for a codec's bug                                                                                                                                                                                                                                                                                                                            |
| Spec 9.0's "a codec that throws other than a refusal" is the rule on detail and reporting an envelope's codec rests on, by [0019](0019-a-relay-terminates-each-leg-and-routes-nothing-past-it.md) and its twins; rewording it to a value that does not write leaves them citing a clause that no longer says what they do (O2)                                                                                  | Accepted: 9.0 keeps the clause and names both codecs, "an envelope's or a payload's codec that throws other than its refusal (sections 9.6 and 17.2)"                                                                                                                                                                                                                                                                                                                         |
| A codec that fails as it reads a request is reported nowhere, on any side, where 9.0 has the error reported; a codec one panic poisons refuses every payload after it, and its application is told nothing (ASVS 5.0 §16.3.4, §16.5.4) (O3)                                                                                                                                                                     | Accepted: a codec that throws other than its refusal, or panics, as it reads a request is reported with the request's connection on every side, as a resolver's throw is; a refusal is not, so a peer's bytes reach no report                                                                                                                                                                                                                                                 |
| Every side can tell a refusal from a bug: the TypeScript side's codecs refuse with a `SyntaxError` and the C# side's with a `FormatException` ([0042](0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md)), the Rust side's with a `CodecRefusal`; only Bead's own `proto` codecs let their library's other types through (O4) | Accepted: every side tells a refusal by its type, as ASP.NET Core's `MalformedInputExceptions` keeps a client's error to its formatter's own types; `readProtoBytes` and `ProtoCodecs.ReadInto` normalize what protobuf-es and Google.Protobuf throw on bytes that do not read, the `codecs.json` players assert the type on every refused row, `proto` included, `payloadCodecOf`, `PayloadCodecs.Of` and `PayloadCodec` state it, and a row of the matrix names each side's |
| The parity clause cited for one answer everywhere goes on to bring the second behaviour to every side at once, and no platform here is unable (O5)                                                                                                                                                                                                                                                              | Accepted: the parity sentence leaves the reasoning                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `PAYLOAD_UNDECODABLE` sends a requester to change a payload that may read; the spec answers an application's function that fails at a stage `PROCEDURE_FAILED`, never the stage's refusal — a verifier (9.2, step 6.2), an admission (step 6.3), a rule (18.2) — as gRPC's INTERNAL, Connect and RFC 9110 §15.6.1 do (O6)                                                                                       | Accepted: a codec that throws other than its refusal, or panics, as it reads a request is answered `PROCEDURE_FAILED` with no detail and reported, its refusal `PAYLOAD_UNDECODABLE` with no detail and not reported, as 17.2 says after its items; items 2 to 6 keep their outcomes, and a gateway's `PAYLOAD_UNDECODABLE` rows read right, the server's `PROCEDURE_FAILED` its 500                                                                                          |
| The Rust side's `decoded()` folds a panic into a `CodecRefusal`, and so erases the one distinction its trait gives (O7)                                                                                                                                                                                                                                                                                         | Accepted: `decoded()` keeps the panic apart; the request's site answers a refusal `PAYLOAD_UNDECODABLE` and a panic `PROCEDURE_FAILED`, reported, and the other sites keep their outcomes                                                                                                                                                                                                                                                                                     |
| `catch_unwind` is sound for the router, but covers neither a codec's own state nor `panic = "abort"`, the default of `wasm32-unknown-unknown`, which the core is checked for; a test gated on `panic = "unwind"` changes nothing, the harness requiring unwind (O8)                                                                                                                                             | Accepted: the matrix's row and [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md) name that target's default, and no test is gated on `panic`                                                                                                                                                                                                                                                                                               |
| No conformance file can script a codec's bug, the application's; the Rust test alone holds the answer, with no twin (O9)                                                                                                                                                                                                                                                                                        | Accepted: the twins land on every side, `a payload whose codec throws other than its refusal is answered PROCEDURE_FAILED, with no detail, and reported, never reaching the callback` and the C# side's, the Rust test renamed to its answer, and the citations move                                                                                                                                                                                                          |

### On the manager typed by its side

The change that types a client's services and a server's by their side, on every side, met one
dissenter ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at xhigh effort, whose
probes sealed the C# interfaces, compiled a marker parameter on the Rust side and forwarded a
server's maker on a client's type to see what caught it. Each claim was verified before its answer,
and each answer that changed the design was probed on all three sides. Its objections, each with
its answer:

| Objection                                                                                                                                                                                                                                                                                                                                    | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The Rust twin is weak: two `compile_fail` doc examples check one wrong maker of three on each side and no error code, and the house's own compile-twin kit, `testing::surface::Consumer`, which checks the code and the message on stable, is never weighed                                                                                  | Accepted: verified, `Consumer::refuses` asserts the code and the message, 26 test files use it, `a_server_does_not_subscribe_it_notifies` is the precedent, and a server's maker forwarded on the client's type leaves both `compile_fail` examples passing. The Rust twin's consumer half refuses the six wrong makers by E0599 and their names, the server's `on_dropped` likewise, and an outside `new` by E0624. Each type keeps one example that compiles, as documentation. [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md) names the consumer twin, and the matrix cites it                                       |
| The Rust named twin is not written, though the draft counts on it to keep the new forwarders above the coverage floor                                                                                                                                                                                                                        | Accepted: verified, no Rust file held it, and `llvm-cov` had not run. Its runtime half makes each side's makers on a connected pair and runs each of the fifteen forwarders; `cargo llvm-cov` over the workspace, CI's command, reads 94.0 % of lines and 94.0 % of regions against the floor's 93.4 and 93.4                                                                                                                                                                                                                                                                                                                                                 |
| The C# interfaces open an extension point no record asked for, and the service layer's refactor made to cope with it departs from the other sides: `RequesterJudging` snapshots the bound and the side once, where the TypeScript and Rust sides read the manager's router at each judging; the split of `IDescribedProcedure` is not probed | Accepted: verified, an outside implementer is CS9044 under an internal member, the TypeScript and Rust sides read the bound at each judging (`service/requester.ts`, `service/manager.rs`), and the split compiled nulls where it said none. Each interface is sealed by `internal ServiceManager Manager { get; }`, implemented explicitly, the C# twin of the Rust newtype's crate-private field. The service layer reaches `Services.Manager`, and `RequesterJudging` and `IDescribedProcedure` stay as they are. The Framework Design Guidelines' versioning cost goes, since no other assembly implements either interface. The C# twin asserts the seal |
| The TypeScript twin's form rests on a false reason: the house already puts `@ts-expect-error` over an absent member, and oxlint refuses only the call form                                                                                                                                                                                   | Accepted, with a correction: verified in `router/__tests__/core.test.ts`, and `void client.services.getCommand;` passes `tsc` and oxlint. But over `{} as IClient` those lines read a member of an undefined `services` and throw once run, so the twin holds them over two real managers typed by side: seven directives, one per refusal the other sides make, the key-set over the facades' own property types beside them. No lint refusal is cited                                                                                                                                                                                                       |
| `dropped` stays on the server's type though no server can hear it, against the design's own criterion that a type states 16.11's partition and no more; the TypeScript cost is lower than stated                                                                                                                                             | Accepted: verified, `dropped` is emitted on the notification's path alone on every side, and every listener in the tree is a client's. The server's type carries `debug` and `deprecated` alone. On the TypeScript side its six event members take `Exclude<SERVICE_MANAGER_EVENTS, 'dropped'>` inline, and `IServiceManager` redeclares them over the whole map (TS2320); inline, since an exported alias would be a name no other side has. Each twin holds it                                                                                                                                                                                              |
| The Rust side gets public typed constructors no other side has and nothing needs, the client's taking options no client reads, and fixing a signature the `ServiceRouter` variant over a trait may want to change                                                                                                                            | Accepted: verified, `client.rs` and `server.rs` are their only callers, and the players build the untyped `ServiceManager::new`. Both are `pub(crate)`. The surface gains the types and their members but no constructor, as on the other sides, and the consumer half refuses `ServiceManagerClient::new` from outside the crate (E0624)                                                                                                                                                                                                                                                                                                                     |
| "No Differences row" is wrong: on the Rust side the type proves its router's side, on the TypeScript and C# sides it narrows one object that a cast, or a facade an application writes, reaches across                                                                                                                                       | Accepted: verified, `IServiceManagerClient s = new ServiceManager(serverRouter)` compiles, and its TypeScript form alike; the fixtures and the bench write their own `IClient`, and the C# twin asserts the cross-cast. The seal does not close it, since one class still implements both interfaces. A Differences row of kind `open` states it, naming the sealed classes and the wrapper object that would close it. The Consequences say the same, and a `// !` beside the C# interfaces warns that a type test between them proves no side                                                                                                               |
| Two reasons do not hold: the marker form has a name, its alias, and a defaulted phantom parameter is no transition typestate; and the amendment of [0047](0047-every-side-shows-one-public-surface.md)'s rule on options members widens it to every type that names its case                                                                 | Accepted in part: verified, the marker probe compiles clean with `ServiceManager::new()` inferring the default. Both reasons are withdrawn, and the amendment of 0047 is its makers sentence alone, the type-of-its-own reasoning this record's. The newtype stays, on its real trade: two names that map name for name onto the other sides' interfaces, against six public names with no counterpart, each an `own:` or `alone` row of `tools/names.tsv`, and a wrong maker that reads "exists … but its trait bounds were not satisfied" where every other side says the member does not exist. Item 1 records it                                          |
| Two doc comments still state a single manager, and the new Rust runtime names are exactly those beadc gives a service named `ServiceManager`                                                                                                                                                                                                 | Accepted: verified, `IRouterLike`'s doc and `ServiceManager`'s summary, and `classNamesOf` with `CLASS_SUFFIXES`. Both doc comments say the untyped manager serves either side. "Where it lives" says the Rust names join `RUNTIME_TYPES` with beadc's Rust target                                                                                                                                                                                                                                                                                                                                                                                            |

### On the public API made simpler

The change that makes the public API simpler on every side met six rounds, each with one dissenter
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at xhigh effort. The first judged
the draft and the second what its revision moved. The third judged the helpers, the options that
exclude each other, Rust's rule on options structs and what the second had changed. The fourth judged
what the third had changed: a relayed `JWT`, the one option for a credential, the setters and the
resolvers let go. The fifth judged the `aud` of a relayed `JWT`, on which it had no objection, and the
resolvers let go. The sixth judged the Rust side's resolvers let go alone, over the dispose of a
server: one queue for every way out, against the smaller form that was taken.

What this record and those it links decide of it: a call in one form, a service's server with no
session type, connections named by `to`, `toEach` and `toOthers`, one word on every side for five
names ([0003](0003-one-word-one-meaning.md)), a transport's `error` with no connection that gives
none ([0026](0026-a-server-tells-each-refusal-it-judges-and-a-client-names-the-one-it-reads.md)),
a setter beside each option of a Rust call
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)), a filter
that reads its subscriber's session ([0010](0010-a-request-presents-a-credential-of-a-scheme.md)),
one option for a connect's credential
([0032](0032-a-websocket-upgrade-from-no-page-carries-its-credential-beside-every-envelope.md)),
resolvers over the application's dependencies, here and in what `beadc init` writes
([0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)),
a TypeScript server that finds `node:http` and `ws` itself
([0047](0047-every-side-shows-one-public-surface.md)), a disposed Rust router that lets go of its
resolvers
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)), and what only a
side's inside uses internal on every side ([0047](0047-every-side-shows-one-public-surface.md)). The
first round's objections, each with its answer:

| Objection                                                                                                                                                                                                         | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1. Ending a session does not take a role away: the same token subscribes again and hears the administrators' notification                                                                                        | Accepted. Acting before a token ends takes the token refused, then `endSession`. The application lists the `jti` it withdrew, read by the subscribing procedure's hook and by the filter, so that a call in flight is covered too. Spec 13.10 says it, and the guide shows it                                                                                                                                                                                                                                                                                                                                                        |
| T2. A handle that is missing notifies everyone. A call of its own, its handle required, would refuse it on every side                                                                                             | Accepted in the end: see U5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| T3. The Rust resolver is heavier than it needs to be, and `Dependencies {}` fails hello's lints                                                                                                                   | Accepted. A resolver is an `async fn answer(given, call)`. The core gains `resolver_of` and `ResolverCall`, and `init` writes `Given` and `pub struct Dependencies;`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| T4. The data that moves with the later end can keep a right withdrawn. An `ELSEWHERE` first given with no end is never replaced. The instant of issue is not weighed                                              | Accepted in part. An `ELSEWHERE`'s data is what its verifier made of the credential presented last, until that credential's end (U2). Among `JWT`s of one end, the one presented last gives the data, by the order of the requests. Ordering by `iat` is refused: the older token still gives its right to each call that presents it, "Ending a session refuses no credential, so a credential that still holds opens it anew" (spec 13.10), and RFC 7519 §4.1.4 bounds its claims by `exp`. The filter would hide a right the calls still have. A right to withdraw sooner is T1's                                                 |
| T5. TypeScript's rejection of a command before its offer is a difference no platform imposes                                                                                                                      | Accepted. The synchronous throw stays, the three sides refuse at the call, and a twin holds it. No row, no line of the CHANGELOG                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| T6. The end of the empty handle is not silent in TypeScript                                                                                                                                                       | Accepted. A test for `''` gives TS2367. The CHANGELOG says so, and that JavaScript alone is not warned                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| T7. The demo is not designed, and its resolvers made by hand do not fit the form, "a function generated code alone can use"                                                                                       | Accepted in part. The demo's 15 procedures made by hand become two services written over the layer, their files listed. `resolversOf<Dependencies>()(procedures)` takes one type argument by hand. Refused, that generated code alone could use the draft's function: `resolversOf<typeof GreeterProcedures, IDependencies, object>(GreeterProcedures)` compiles over a service written by hand, as a probe of the round showed                                                                                                                                                                                                      |
| T8. A resolver that opens or ends a session cannot reach the server its wiring builds. Only a separate constant, read by a thunk, compiles                                                                        | Accepted in part: see U4 for the form. Refused, that only a separate constant compiles: "const wiring: IWiring<string> = createWiring(…)", with the thunk inline, does, as a probe of the round showed                                                                                                                                                                                                                                                                                                                                                                                                                               |
| T9. The rule on names exists, and `HelloOutbound` makes it refuse more                                                                                                                                            | Accepted. `Outbound` joins the reserved suffixes on every target, with its tests and its row in the builder's README. The CHANGELOG tells the new refusal                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| T10. "Easy to test" was asked for and not judged: a resolver's fake needs the procedure's fields                                                                                                                  | Accepted in part. `IServiceOutbound` holds the calls' signatures alone, so plain functions are fakes, and the guide tests a resolver over the in-memory transport on each side. C# needs nothing for it: its generated records hold delegates ("public delegate Task Notifier", `implementations/dotnet/src/Bead.Core/Service/ServiceServer.cs`), and a lambda is one. Refused, that it was asked for: the round's subject, its additions and the review do not say it (the subject gives the resolvers "Two parameters: the application's dependencies, then what a resolver needs of its service"). The change stands on its merit |
| T11. The connection's session is copied once per subscriber: one copy, frozen, would serve                                                                                                                        | Accepted in part. One copy per stored session, made when a filter first reads it, dropped at the next `set` or `updateData`. Refused, the freeze: ECMA-262's `Object.freeze` throws on a typed array that has elements, "Cannot freeze array buffer views with elements" in V8, and leaves a `Map` or a `Date` open to change. A filter must not change what it reads, as a resolver must not change a credential's data                                                                                                                                                                                                             |
| T12. The list of the names each side stops exporting misses a record, two Rust fuzz targets and a member                                                                                                          | Accepted. Record 0063, `debug_filter.rs`, `jwt.rs` and `MetricsRegistry::attach` are in the work, with the matrix's row "A session manager's timers", which rests on what goes                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| T13. Smaller things: an rpc named `Index` or `Resolver` takes a file of the layout, two functions where one serves, a sentence of the cookbook, the comment on `session`, a string in `init`, and `IServerLayers` | Accepted. The index and the definer sit beside the procedures' folder, and a constant that would collide takes a trailing `_`. `resolversOf` alone covers every kind. The sentence, the comment and the string are in the work. `IServerLayers` keeps `transport` and `sessions`                                                                                                                                                                                                                                                                                                                                                     |
| T14. For a server that finds `node:http` and `ws` itself, the draft weighs a cost already paid: the module loads no more in a browser today                                                                       | Accepted. The cost and its assumption are dropped, and the import is static                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

The second round:

| Objection                                                                                                                                                                                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1. As the stages write it, a `JWT` that ends sooner gives its data to the session when it subscribes, and it is read past its `exp`, since a call that joins a kept session runs with the kept end | Accepted in part. The call carries its credential's own end, and the rules compare that one; a twin has the shorter token subscribe. Refused, "Only U2's rule closes that one", of the session ended while the shorter token resolves: a session opened anew takes the end of the credential that opens it, so it ends with that token and its subscription with it, on the three sides, where a run finds no subscription 45 minutes on. Spec 13.10 now says it, and the CHANGELOG tells the change                                                                                                                                                                                                                                                                                                                                                                                      |
| U2. The rule for an `ELSEWHERE` reads a session its verifier says no longer holds, and one rule would serve both schemes: the credential presented last, and nothing past its end                   | Accepted in part, and revises round 1 (T4): "The verifier alone knew that end" was wrong, since spec 13.11 gives the side that end. The data is read until its credential's own end, on both schemes, then none until a later call. Refused, one rule for both: a `JWT`'s claims stand until "the expiration time on or after which the JWT MUST NOT be accepted for processing" (RFC 7519 §4.1.4), and spec 13.10 has the session keep "its end, the later of those its calls resolved to". A token of two hours that holds the subscription would be hidden, from a client that only listens, once a shorter one presented after it ended. The cost is accepted: a first token of 24 hours that says `admin` is read until its end, though each later one is shorter and lacks the role. That token still gives the right to each call that presents it, and T1's two steps withdraw it |
| U3. "Neither depends on the order resolutions settle in" is false until a subscription keeps the session                                                                                            | Accepted. The text promises it for the credential that opened the session and those that resolve while it is kept. The twins' titles say so, and one holds the limit: a credential that settled before leaves nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| U4. The form shown for a sign-in does not compile: the options are made of the dependencies before the server exists                                                                                | Accepted, and revises round 1 (T8). A service of the wiring is one function of the server, which gives its options and its resolvers, so the dependencies are made once and whole. The factory of the resolvers keeps one parameter. Compiled over the three generated wirings                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| U5. In Rust, `.map(NotifyOptions::for_connection).unwrap_or_default()` still reaches everyone, and a required member of an enum would need no exception to the rules                                | Accepted in part, and revises round 1 (T2). The option goes, and the exception to `CLAUDE.md`, record 0044 and `bead-house` with it: a connection is named by `to`, `toEach` or `toOthers`, whose handle is a parameter. T2's reason, "a second record of notifiers on every service", falls: one private function makes the one record for each helper. Refused, the enum in the options, by the user's decision: "One connection is reached by a helper of the resolver's second parameter, never by an option"                                                                                                                                                                                                                                                                                                                                                                         |
| U6. In Rust, the table of resolvers keeps every disposed server, and every disposed client, alive; where it is emptied changes what a call hears                                                    | Accepted. Each handler is let go in the dispose's job, in the function both routers call, after the pending calls are rejected; a panic of a `Drop` is caught and reported. A resolver registered after is let go at once and answers nothing, as on the other sides, and its address stays taken, as there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| U7. The first run cannot be green as its files are owned: generated files nobody owns, `init`'s strings, a row of the matrix                                                                        | Accepted. `builder` owns every generated file, runs right after `spec`, and proves the text it writes. The goldens compile over the runtimes, so each side compiles its own and the integration the whole; a run is green once its three sides are in. `init`'s eight lines and the row are in the lists. Rust's generated files join them, since its service files change under the helpers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| U8. The layout could show one file less a service, the definer in `dependencies.ts`; C#'s index is in its folder where the others have it beside                                                    | Accepted in part. C#'s index moves beside its folder, and `init` refuses no rpc by its name. Refused, the definer in `dependencies.ts`: it takes the constant's name `resolver`, which is the user's own form ("export const countDown = resolver.countDown("), and the round's subject put "the form of the TypeScript resolvers" among what is not judged again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| U9. A pattern on `ResolverCall` needs `..`, `Subscriber` keeps `Eq`, and a clone of the sessions holds the router                                                                                   | Accepted, all three                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

The third round:

| Objection                                                                                                                                                                                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1. Letting go of the router's resolvers frees nothing for a service beadc writes: the service keeps its resolvers a second time, each holds what the service sends, and that holds the service                            | Accepted, and revises round 2 (U6), whose probe registered on the manager alone. A service gives up each resolver as it offers it and keeps the addresses. The tests go through a `ServiceServer` whose resolver holds its service's outbound, and through a whole wiring                                                                                                                                                                                                                                              |
| V2. A `JWT` a relay verified for a destination gives its data and its end to this server's session: a filter then reads the roles of a token this server refuses                                                           | Accepted in part, and revises round 2 (U2), whose rule took every token of the session. Spec 13.10 now has such a `JWT` move nothing of a session kept. Its end moves in 0.19.0, so the CHANGELOG tells the change apart. Refused, that every credential verified for a destination be set aside: an `ELSEWHERE` names no audience, and its verifier is asked "with what that transport carried, whole (section 15.1), and the call's signal" (spec 13.11), the same question for a relayed call and for one made here |
| V3. With the arguments the design gives, the stage `builder` is never launched, and no side may write the generated files                                                                                                  | Accepted, and revises round 2 (U7). Each run has its `parts` and its `first`, `builder` in both, and its `notes` say which files a side owns                                                                                                                                                                                                                                                                                                                                                                           |
| V4. Of the three forms for options that exclude each other, one option on every side, a value or what gives it, is the one to take: a union in TypeScript alone refuses right programs and takes a wrong one               | Accepted. A WebSocket connect has `credential` alone, of the type `CredentialSource`, made as `TransportClientReconnectDelay` is. Record 0032 kept two members because a C# record could not mirror a union; 0007 gives the record that does, and a reconnection's delay is one. Spec 15.15 loses its refusal of both. In C#, a string alone converts, and a function goes by `new(…)`. A broker's password keeps its pair until its options are designed anew                                                         |
| V5. Two dependencies that panic as they drop end the process, under one guard over all the handlers                                                                                                                        | Accepted. Each handler has a guard of its own, and the test has two that panic. The text says the limit: two fields of one value that both panic end the process, which no library catches                                                                                                                                                                                                                                                                                                                             |
| V6. Rust's rule on options structs: the `Option` earns its place, the ban on setters does not                                                                                                                              | Accepted in part. The rule stands but for that ban. The four structs a call takes have a setter beside each field, by hand, and `bead-house` holds them. Refused, the wording that takes tungstenite for its model: its setters are "max_message_size(mut self, max_message_size: Option<usize>)" (tungstenite 0.30.0), so a caller writes `Some` there. The form is hyper's, `max_headers(&mut self, val: usize)`                                                                                                     |
| V7. A session opened anew is wider than the text says: a subscription cancelled while a call resolves leaves the session kept by nothing as well                                                                           | Accepted. The text and the CHANGELOG say "no longer kept", and a twin has the last subscription go                                                                                                                                                                                                                                                                                                                                                                                                                     |
| V8. The steps to withdraw a role rest on `jti`, which an `ELSEWHERE` does not have: one with no end is read for as long as its connection stays, though its verifier now refuses it                                        | Accepted. No new rule: the guide gives an `ELSEWHERE`'s steps, its data carrying what the application withdraws by                                                                                                                                                                                                                                                                                                                                                                                                     |
| V9. In a wiring, `…Offer` is the right name, and C#'s needs no type parameter                                                                                                                                              | Accepted. `…Server` would meet a generated name for a service `Mqtt`; neither member of the C# class reads `TData`                                                                                                                                                                                                                                                                                                                                                                                                     |
| V10. `const { notify } = to(connectionHandle)` hides the `notify` that reaches everyone, and no tool says so                                                                                                               | Accepted. The documents and hello keep what `to` gives under a name, `caller`                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| V11. Texts left wrong: 0044's example, a tag of the CHANGELOG, a dispose's failure beside a drop's panic, a round named that is no longer the one, and a call that reaches a router disposed alone, to be answered as such | Accepted in part. The first four are corrected, with three more records that say a command's options require their connection. Refused, that such a call be answered: the bridge drops the message, "if self.disposal.is_set() { return; }" (`implementations/rust/crates/bead/src/router/server.rs`), and "a disposed router is done with its transport: nothing more goes out on it" (`router/core.rs`). The text says it hears nothing, and a test holds it                                                         |
| V12. By reading: a relayed token already prolongs a subscription here; a shared generated file has one final text, so the commits of run 1 cannot each build; the disposed mark must be read under the table's lock        | Accepted, all three. The first was then run on the released TypeScript side                                                                                                                                                                                                                                                                                                                                                                                                                                            |

The fourth round:

| Objection                                                                                                                                                                                                                 | Answer                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W1. A `JWT` a relay verified whose `aud` names this side as well must still move its session: one token serves the server and the device behind it, and the session ends while the client holds a token this server takes | Accepted, and revises round 3 (V2), whose rule set every relayed `JWT` aside. Such a `JWT` moves its session's end and its data when its `aud` names this side's audience, and nothing otherwise. Each side's credentials hold that audience and read it. Spec 13.10 says it, a conversation and a twin hold it, and the CHANGELOG's line is about the other tokens alone |
| W2. In Rust, a resolver registered after the dispose is dropped inside the table's lock: one whose dependency registers as it drops never returns, and one whose dependency panics throws at its caller                   | Accepted. The handler is dropped once the lock is released, its address taken, and its panic is reported by the router. Two native tests hold it                                                                                                                                                                                                                          |
| W3. In C#, a credential bound from configuration is lost under `CredentialSource`, and nothing says so                                                                                                                    | Accepted. The type carries a `[TypeConverter]` that takes a string, and a native test binds a connect                                                                                                                                                                                                                                                                     |
| W4. One guard a handler does not cover a hook's dependency and its resolver's that both panic, and the value that holds the two is Bead's                                                                                 | Accepted, beyond its remedy, and revises round 3 (V5). A handler taken apart by the dispose still ended the process for a resolver that ran past it. The value that holds the callback, the rules and the admission guards each as it is dropped, wherever that is. The limit is about one value of the application's own                                                 |
| W5. The CHANGELOG says that a JavaScript application alone hears nothing of the old option's name, and some TypeScript programs compile too                                                                               | Accepted, in wider words: options that reach the call by a variable of no declared type, or by a spread. The silence stays, as for every name an option does not know                                                                                                                                                                                                     |
| W6. The check of the setters, as worded, passes a struct a call takes that has none                                                                                                                                       | Accepted. The check names the four structs, and holds to the same any other that has a setter                                                                                                                                                                                                                                                                             |
| W7. Two sentences on what a dispose lets go of say more than the runs show: a resolver still running, and a service's hooks                                                                                               | Accepted. A resolver still running is let go as it ends, and W4's guard now reports its panic in the same words. A hook goes with its service, which an application that keeps what it sends keeps                                                                                                                                                                        |

The fifth round:

| Objection                                                                                                                                                                    | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| X1. The dispose drops the application's dependencies in a turn of the router's owner, so one that joins its own worker as it drops makes the dispose wait for ever           | Accepted, beyond its remedy, and revises round 2 (U6), which let each handler go "in the dispose's job". A drop made in a task of the runtime still held a runtime of one thread, at a dispose, in a late registration and at the end of a call. A router now empties one queue on a thread that may block, and the dispose of a server, a router or a client settles after it                                                                                                                                                                                                                                                                                                                         |
| X2. An answer the application keeps holds its resolver and all its callback captured, for good when the resolver's own dependencies keep it                                  | Accepted. A call keeps the payload's limit and whether its handler notifies, never the handler. An answer kept holds its result's codec alone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| X3. A service's admission hooks are kept for good when they read the dependencies, as in a service beadc writes, and separate values that panic as they drop end the process | Accepted in part, and revises round 4 (W7), which let a hook go with its service. A service gives up its hooks as it gives up its resolvers, each within a guard of its own. So do its descriptors, its commands and its notifiers, whose codecs met under one guard in the same way. Refused, "as in a service beadc writes": beadc's wiring makes the dependencies before the service's outbound exists, and `Given` holds the two side by side (`pub dependencies: Arc<Dependencies>`, `pub hello: HelloOutbound`). A hook that reads such dependencies was let go of at the dispose, as a probe of the round showed. The cycle asks the application to put the outbound in its dependencies itself |
| X4. An offer that fails halfway drops the resolvers it had not registered outside any guard: a panic comes out of `offer` in place of its refusal, and two end the process   | Accepted, and revises round 3 (V1), whose text said that giving them up costs nothing. `offer` lets each go as a dispose does, and gives its refusal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| X5. A resolver's two codecs are the application's too, and no guard covers them                                                                                              | Accepted, and revises round 4 (W4), whose guard named three things. One wrapper holds each thing the application gave, and its drop is the guard, so there is no list to forget one in. The unit tests that build a resolver by hand are adapted and pass                                                                                                                                                                                                                                                                                                                                                                                                                                              |

The sixth round, on the Rust side's resolvers let go alone:

| Objection                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Y1. The dispose waits for a thread of the runtime's that may block, and may never get one, though no dependency blocks or fails                | Accepted, and revises round 5 (X1), whose dispose settled after the drops. A dispose does not wait for them, and disposes of its transport all the same. A native test takes every blocking thread                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Y2. A clock that panics as the pending calls' timers are cancelled keeps the resolvers for good, since they are let go after                   | Accepted, and revises round 2 (U6), which let them go "after the pending calls are rejected". They are taken right after the disposed mark, in a value whose `Drop` lets them go. The order was the fault: the queue with that order lets go too, so this objection does not choose between the two forms. The native test plays a clock that panics at every cancel                                                                                                                                                                                                                                                                                                                             |
| Y3. One drop that never ends holds the dispose, the transport behind it and every later dispose                                                | Accepted. A dispose that does not wait is the one of the three answers that passes every probe. It rests on Y1 and on the dispose before this change, which closes the port, and on no common practice: tokio's `JoinSet::shutdown` and tonic's graceful shutdown do wait                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Y4. One queue for every way out, a guard for each thing given and a `Drop` for a service serve only destructors that fail or block             | Accepted in part, and revises rounds 4 (W2, W4, W7) and 5 (X1, X3, X4, X5). The small form is taken: one guard a resolver, at the dispose alone. Elsewhere a panic comes out to the caller, or ends the process when there are two. The doc comments and record 0044 say what is asked of a destructor. Refused, that nothing be added: a runtime that shuts down behind a dispose drops the closure unrun, its guard with it, and two resolvers with one failing dependency each end the process, which the code without this change does not, as a probe of the round showed. The handlers go in a value whose `Drop` guards each, about ten lines, and that probe then gives 40 reports of 40 |
| Y5. "So each panic is reported before the dispose settles" does not hold, so the wait does not buy it                                          | Accepted in part. The sentence goes with the wait. Refused, that the wait bought nothing: in an ordinary dispose the queue has every report in as it settles, and the form kept does not. That is given up, and written: a report may come after the dispose settled. It still reaches a listener whose server the application has dropped                                                                                                                                                                                                                                                                                                                                                       |
| Y6. A descriptor's rules that hold the dependencies keep their service for good, in both forms, and the text reads as if every cycle were gone | Accepted, and wider: a descriptor's codec does the same. It is among the limits. The code without this change keeps such a service too, and beadc writes no such rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Judged: the first round's design and rationale, whole, and the user's decision on `to`, `toEach` and
`toOthers`, over the three implementations, `builder/` and its goldens, `examples/hello`, the
TypeScript demo, `spec/spec.md` 11.3, 13.6, 13.10 and 13.11,
`spec/generators/make_conversations.py`, `docs/support.md`, `docs/guides/` and the records 0003,
0010, 0018, 0023, 0044, 0047, 0049, 0058, 0062 and 0063, at `4f6c9b517`; then the second round's
design and rationale over the same tree at `750f42a58`, with spec 13.8, 14.3 and 15.15, the records
0007, 0032 and 0050, `bead-house`, `.claude/workflows/bead-implement-every-side.js`, and the sources
of tungstenite, rustls, hyper and tokio; then the third round's design on four points, over the same
tree, with spec 13.4, the three sides' credential resolvers and interop services, the C# core's
options bound by .NET's configuration, the Rust core's `router/core.rs`, `service/manager.rs` and
`service.rs`, and `bead-house/src/options.rs`; then the fourth round's design on two points, over
the same tree, with spec 13.10 and 14.3, the Rust core's `server.rs`, `owner.rs`, `payloads.rs` and
`credentials.rs` and the RFCs 7519, 8707, 8725 and 9068 at their source; then the fifth round's
design on the Rust side's resolvers let go, at `e39ac7559` over the code of the server's dispose,
with the Rust core's `router/core.rs`, `service.rs` and `platform.rs`, the Rust API Guidelines, and
the sources of tokio, hyper, axum and tonic; one dissent a round by Opus 5.6 (`claude-opus-5-6`), at
xhigh effort, each objection verified before its answer.

### On an offer refused whole, and a notification's payloads

The change that takes an offer whole or not at all, that refuses a notification asked for again with
another payload, and that gives the TypeScript server its sessions' defaults met one dissenter
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at xhigh effort, whose probes ran two
offers at once and put a refused service back on a second server. Each claim was verified before its
answer. Its objections, each with its answer:

| Objection                                                                                                                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1. Judged first and registered one by one, an offer still ends half way when two are made at once                                  | Accepted. Verified: in 50 rounds of 50, on the C# and the Rust sides, one of two such offers was refused part way, its first resolvers left answering. The offer is one batch, held by the router's table and its registry, so what it was judged against is what it registers on. The two sides with threads play two offers at once that share an address. The batch is internal: `IRouterLike` is as it was                                                                            |
| A2. The Rust side skips a hook it does not find, so a service put back after a refusal serves a guarded procedure with no admission | Accepted. Verified on a patch that puts the service back. No service is put back, and a resolver whose hook its service let go of is refused with a `ProgrammerError`, as the C# side throws there                                                                                                                                                                                                                                                                                        |
| A3. "The service is as it was" reverses record 0044, and leaks on the Rust side                                                     | Accepted. Verified: a service put back keeps its resolvers, which keep the service. The server is as it was and the service is spent, so "a service is offered on one server, once" holds. [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md) says what a refused offer lets go of, and this record's two sentences on a part registered are gone                                                                                                       |
| A4. An offer judged procedure by procedure misses what it refuses against itself, and leaves its names in the registry              | Accepted. Verified: `getHTTPStatus` at 7/1 and `getHttpStatus` at 7/2 are each taken alone and refused together, and what a refused offer had declared kept its places under the ceiling. The registry journals what a batch adds and takes it back, commands included                                                                                                                                                                                                                    |
| B1. The C# and Rust sides compare types, and codec identity refuses on the TypeScript side what they take                           | Accepted in part. Verified: by identity, two copies of a generated file pass in JSON and fail in protobuf. A codec Bead makes carries its encoding, or its message's schema, and one an application wrote is compared with nothing. Refused, that the mark be the message's type name: the C# side (`ServiceManager.cs:868`) and the Rust side (`manager/notification.rs:815`) compare the generated types, so a message generated twice is two types there, where one name would take it |
| C1. `sessions` is taken already on the three facades, which stop compiling, then refuse their own servers                           | Accepted, by the first of its two ways. Verified: TS2320 on each facade. A facade's one `sessions` is a function that builds them or an object of their defaults, typed `Omit<ISessionManagerOptions, 'clock'>`, and the facade splits it before `createServer`                                                                                                                                                                                                                           |
| A5. What an application written against 0.21 loses is not said                                                                      | Accepted. The CHANGELOG has a **Breaking** line of its own for the offer, and a later `on` is refused by name on every side, played on the three                                                                                                                                                                                                                                                                                                                                          |
| A6. An `on` made while an offer is under way escapes the refusal                                                                    | Accepted. Verified on the C# and Rust sides. An offer under way is a state of the service. An `on` from the offer's own thread joins the batch, and one from another thread waits for its end. Each is played. A second offer refused by the service's own resolver was the C# side's alone, and none is taken now                                                                                                                                                                        |
| D1. The interop's `register` handler is at fault, and the libraries are not                                                         | Accepted. Verified. The three handlers and the sentence of `spec/interop-service.json` change, with a conversation. No library file does, so the CHANGELOG has no line for it                                                                                                                                                                                                                                                                                                             |
| D2. A destination of `12.0` is read by two sides and refused by the third                                                           | Accepted. Verified: `GetUInt32` throws where the two others give 12. The handler takes an integer from 1 to 4294967295 however its JSON writes it (RFC 8259, section 6), and the conversation plays `12.0`                                                                                                                                                                                                                                                                                |
| D3. In `relay.ts` the nulls that do pass are three others                                                                           | Accepted, by its second way: they are left. The types refuse `null` for `destinationId`, `timeout` and `replaces`, and a check for a caller without types would be the TypeScript side's alone                                                                                                                                                                                                                                                                                            |
| A7. The same half-way state is left in `on` given a set, and in a client side                                                       | Accepted, by its second way. This record says both are taken one at a time. After an offer each `on` is a registration of its own, and a client side refused as it is built leaves the names it declared and nothing a caller can reach                                                                                                                                                                                                                                                   |
| A8. A refused offer leaves its commands made                                                                                        | Accepted. Verified on the TypeScript side. The commands and the notifiers are the service's once the batch is taken, so a refused service's command is refused as before an offer                                                                                                                                                                                                                                                                                                         |
| B2. The part covers one codec of three                                                                                              | Accepted. Verified. The request's, the result's and the notification's are compared on every side, which adds the result's type on the C# side                                                                                                                                                                                                                                                                                                                                            |
| C2. No cell leaves `UNTESTED_OPEN`                                                                                                  | Accepted. Verified: 24 with the row and 24 without. The row goes, the ceiling stays, and [0047](0047-every-side-shows-one-public-surface.md), [0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md) and the builder's consumer are brought to it                                                                                                                                                                                        |
| E1. The order asked for is the order the three memory clients have                                                                  | Accepted. Verified on every side: spec 15.15 states it and one twin plays it over every transport. The part is dropped                                                                                                                                                                                                                                                                                                                                                                    |

Judged: the draft of the change; the service, the service manager, the router's core, the metrics'
registry and the relay of the three sides, with `payloads.ts` and `proto/codec.ts`; the TypeScript
`server.ts`, `server-types.ts` and the three facades; the three interop handlers,
`spec/interop-service.json` and `spec/generators/make_conversations.py`;
`builder/test/consumer/use-wiring.ts` and its type test; `docs/support.md`, `tools/check-citations.mjs`,
spec 14.1, 15.15, 16.6 and 16.10, `spec/debugging.md` 7, and the records 0018, 0044, 0047, 0058 and
0063, at `99adfb593`; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

### On an offer made within another, and a protobuf message loaded twice

The code of the change above met one dissenter
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at xhigh effort, whose probes made an
offer within another, gave resolvers from other threads and loaded one message twice. Each claim was
played before its answer. Its objections, each with its answer:

| Objection                                                                                                                                                 | Answer                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. On C#, a service offered within another's offer loses both: each offer returns as taken, and no resolver answers                                      | Accepted. Verified: five resolvers of five answered `SERVICE_UNKNOWN`. What an offer asks of its server is read before the batch, so nothing of the application's runs in one and none is made within another. One test plays it on every side                                                                                                                    |
| T2. On C# and TypeScript, a service told as taken is withdrawn when the offer around it is refused                                                        | Accepted. Verified, its names gone from a registry two servers share. The TypeScript side reads its server before the batch too, and a run of its journal within another keeps its own additions. A `services` an application writes still runs within the batch there: a name that both offers declare to one registry stays the first one's, and goes with it   |
| T3. On C#, an offer holds three locks over the application's code, so one that waits on another thread's `On` never ends                                  | Accepted, and revises round 1 (A6): a resolver given while the offer is under way joins it, whichever thread gives it, and only one given as the batch is taken waits. Verified: `On` had not returned after 3 seconds. The same wait was found in a router written by hand, which the C# side called under the service's lock, and it is gone from there as well |
| T4. On Rust, a resolver refused after the offer drops its codec under the service's lock, and a codec that asks its service as it drops blocks its thread | Accepted. Verified: `on` had not returned after 10 seconds. The notifier outlives the lock, as the batch does                                                                                                                                                                                                                                                     |
| T5. On TypeScript, one protobuf message loaded twice is refused as two payloads                                                                           | Accepted, and revises round 1 (B1): the mark is the message's full name. protobuf-es holds two schemas of one name for one message (`isMessage`), where a message generated twice is two types on C# and Rust, whose notification is typed by them and cannot be handed out as another's. Revised below, on a notification of two copies                          |
| T6. A facade's `sessions` breaks a program that reads the member, and the CHANGELOG lists it as added                                                     | Accepted. Verified by compiling: a facade of the application's own that hands the member on stops compiling. The union stays, and the CHANGELOG has a **Breaking** line that says how to tell the two apart                                                                                                                                                       |
| T7. `surface.txt` names the type of a facade's `sessions` and no longer says what it is                                                                   | Accepted. Verified: a break of the member passed the surface check. The union is written in the member, and the same break now fails                                                                                                                                                                                                                              |
| T8. On C#, each resolver registered alone copies the whole table                                                                                          | Accepted. Verified: 20,000 of them took 7.6 seconds or more and 5.9 GiB, and take 71 ms and 12 MiB. Only a batch replaces the table                                                                                                                                                                                                                               |
| T9. The record says of every message what holds for protobuf alone                                                                                        | Accepted. JSON is one payload on the TypeScript side, whatever its type. This record, the matrix and the CHANGELOG say so                                                                                                                                                                                                                                         |
| T10. On C#, a service whose offer was refused is told it is offered already                                                                               | Accepted. The three sides say `a service is offered on one server, once`                                                                                                                                                                                                                                                                                          |

Judged: the service, the service manager, the router's core and the metrics' registry of the three
sides, with `journal.ts`, `payloads.ts`, `proto/codec.ts`, `server-types.ts`, the three facades and
`surface.txt` on the TypeScript side; this record, `docs/support.md` and `CHANGELOG.md`, at
`7f328c756`; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

### On a router written by hand, a server with no admission to give, and a codec that panics

The code that answered the objections above met one dissenter
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at xhigh effort, whose probes put a
router written by hand, a server of an application's own and a codec that panics under an offer. Each
claim was played before its answer. Its objections, each with its answer:

| Objection                                                                                                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. On C#, a notification is lost, with nothing reported, when a router written by hand calls its resolver before its registration returns | Accepted, and revises round 2 (T3), whose answer let go of the lock that made such a call wait. Verified: the first state was lost in the offer and in an `On` after it. The notifier is held as the registration returns or as the first call comes, whichever is first. The remedy offered kept the notifier of a resolver that the router calls and then refuses after the offer, which is let go of as well. The TypeScript side lost the same notification when the resolver notifies before it awaits anything: a call made within a registration waits for its end there |
| T2. On C# and TypeScript, a server that gives no admission of a session opens the procedures that ask for one                              | Accepted. Verified: a call in no session was answered. The offer is refused as the member is read, by the same words on both sides. A service that asks for no session is still taken                                                                                                                                                                                                                                                                                                                                                                                           |
| T3. On Rust, a codec whose `Clone` panics in an offer leaves its service under way: `on` returns `Ok(())` and registers nothing            | Accepted, and revises round 2, which had read it and not played it. Verified for the codec of a request, a command and a notification. An offer that unwinds spends its service and drops what it was given, with the lock let go of. The panic still reaches the caller                                                                                                                                                                                                                                                                                                        |
| T4. The [matrix](../support.md) lacks two test titles                                                                                      | Accepted. Its row of the service layer names both                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| T5. The doc comment of an offer promises that a refused one registers nothing, which a router written by hand does not hold                | Accepted. Verified: a procedure before the one at fault still answered. The comment says it on both sides                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Judged: `Service/ServiceServer.cs` on the C# side, `service/server.ts`, `envelope/payloads.ts` and
`proto/codec.ts` on the TypeScript side, `service.rs` on the Rust side, with this record and
`docs/support.md`, at `acbd50c26`; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

### On a call made while a router registers its resolver

The answer to the first objection above met one dissenter
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at xhigh effort, whose probes had a
router written by hand call a resolver as it registered it, then keep it or refuse it. Each claim was
played before its answer. Its objections, each with its answer:

| Objection                                                                                                                                                                                                                                       | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Z1. On TypeScript, the turn a call waits for the end of its registration loses a notification sent right after the call, turns two calls round, hides an abort from the resolver, and lets a refused resolver notify through the one given next | Accepted, and revises round 3 (T1), whose answer made such a call wait. Verified: the four come with the wait and go with it. A resolver called as it is registered runs at once, and what it notifies to its subscribers before the registration returned is sent to nobody. `IRouterLike.registerResolver` says that a router calls a resolver once it returned. C# sends that notification, since another thread may make the call: the difference is an open row of the [matrix](../support.md)                                    |
| Z2. On C#, a resolver that its router calls and then refuses notifies all the same, for as long as that call lasts, and the test does not play it                                                                                               | Accepted, and revises round 3, which said that such a resolver notifies nobody. Verified: a subscriber of the resolver that has the address heard the one refused. The code stays. Held before the registration, a notifier would also send what the service notifies while a resolver never called is refused, and a call that waited for the end of its registration would block a router that waits for the call. This record says that a resolver notifies nobody once refused, and the test notifies within the call and after it |

Judged: `Service/ServiceServer.cs` and its tests on the C# side, `service/server.ts` and its tests on the
TypeScript side, with this record, as the answers above left them over `acbd50c26`; dissent by Opus 5.6
(`claude-opus-5-6`) at xhigh effort.

### On one name at one address, and one service id

The change that refuses a list of two service ids, or of one name at two addresses, met one dissenter
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at xhigh effort, over a draft of it on
the three sides. Each claim was played or read again before its answer. It closes what the rounds "On
two procedures at one address" of
[0017](0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md) left open: a window that
paces both procedures of a name, a name refused in a list only where a side counts, and service ids that
no side compares. Its objections, each with its answer:

| Objection                                                                                                                                                                        | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. The service id check hides the first reason of 16.10 and blames the sound procedure: a client side of `9/1` and `0/1` loses `out of its range`, and on Rust its typed reason | Accepted in part. Played on the three sides. Before a list is refused for an id or a name, its procedures meet the first two reasons of 16.10, in order, up to the one refused, so the one at fault is told by its own reason. Refused, a check of every procedure of every list: it would refuse a service server that holds a request at `0/1` with no resolver, and a client side that holds a command there, both built today on the three sides: 0017, Consequences, has a client side's "commands' resolvers as `on` registers them, a service server's resolvers and commands as it is offered". Refused too, that 16.10's MUST is broken: spec 16.1 binds "a resolver registered, a requester made, a notification registered", and this record's Decision says "A descriptor is no declaration" |
| T2. A list of two services is the only way to offer two services whole or not at all, and to give both one record of hooks                                                       | Accepted. Played on TypeScript. This record and the CHANGELOG say what is lost: two offers are two, the first standing when the second is refused, and each service takes the hooks its own procedures name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| T3. The test of an offer its registry refuses, turned into a test of the refusal, no longer shows that the offer gives its names back                                            | Accepted. The test keeps its subject: another service holds the name, and the offer refused holds one of its own before it. A registry that keeps a refused offer's names fails it on the three sides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| T4. The reason given, that an application reads a service by its procedures' names, is untrue on TypeScript, and true of windows alone on C# and Rust                            | Accepted. This record gives the reasons that hold on every side, says that the window's name is the C# and Rust sides', and weighs the refusal of a window alone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| T5. A sentence of 16.7 on a service's list is not the spec's to say, and nothing would hold it                                                                                   | Accepted. The spec stays as it is: section 16 binds a declaration, a list is none, and no conformance file plays one. The refusal is a row of this record's table, beside the one of two procedures at one address                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| T6. "The address first, then the service id" is an order no list can show                                                                                                        | Accepted. Played over 22,621 lists: the two orders refuse alike. This record and the tests say what can be seen, the address and the service id each before the name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| T7. "The same words on the three sides", and no words given                                                                                                                      | Accepted. Each sentence names both procedures with their addresses, then the rule: "a service has one id", "a name has one address". On TypeScript the list's order is the record's, whose integer-like keys come first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| T8. No test is left to show that a router keeps one name at two addresses                                                                                                        | Accepted. `serves and calls each of two procedures of one name, at its own address` keeps its title, through two service servers and two client sides, each at its own window. A router that refuses the second fails it on the three sides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| T9. 16.7 also asks for one revision a service, of which nothing is said                                                                                                          | Accepted. Played on the three sides: such a list is taken, and this record says why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| T10. More texts turn false than the draft names                                                                                                                                  | Accepted. Two passages and a cell of 0017, this record's table, its section on a list and its consequences, the doc comments of a window and of the constructors, and two rows of the matrix go with the change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| T11. A key by address should stay one, where the draft would key by name                                                                                                         | Accepted. Read on the three sides: the router, its registry and the service layer look a procedure up by its address, and no map's key folds two spellings into one name. The keys stay, and the Rust comment gives that reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Judged: `service/server.ts`, `service/client.ts` and `service/identity.ts` on the TypeScript side,
`Service/ServiceServer.cs`, `Service/ServiceClient.cs` and `Service/Identity.cs` on the C# side,
`service.rs` and `service/identity.rs` on the Rust side, their tests, spec 16, `docs/support.md`,
`CHANGELOG.md` and the records 0017 and 0018, at `bd06d3b6f`; dissent by Opus 5.6 (`claude-opus-5-6`) at
xhigh effort.

### On one name at one address, and one service id, a second round

A second round, the last, met the code of T1's answer alone, which no dissenter had read. 112,900 lists
were played on the three sides, and each gave the words and the type of error that the rule gives. Its
two objections, each played again before its answer:

| Objection                                                                                                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1. The tests hold neither the order in which the identities are read nor where the reading stops: no list common to the three sides has two procedures whose identities are at fault, or one after the procedure refused      | Accepted. The loop read backwards passed the two twins on C# and Rust, and read over the whole list it passed them on TypeScript and Rust. One list now has a second identity at fault, and one is added whose last procedure, past the one refused, is of service 0. Each of these changes now fails the twins on every side that can hold it |
| U2. Record 0017 says that a bad identity is told first, which is untrue of one after the procedure refused: a client side of `9/1`, `10/1` and `0/1` was told of service 0, and is now told that `10/1` is of a second service | Accepted. Played on the three sides. 0017 says that the fault told is that of the procedure refused or of one before it. The rule stays: the procedure told is itself at fault, and it comes first in the list                                                                                                                                 |

Judged: `service/server.ts`, `Service/ServiceServer.cs` and `service.rs`, their tests, and the records
0017 and 0018, at `bd06d3b6f` with the first round's change; dissent by Opus 5.6 (`claude-opus-5-6`) at
xhigh effort.

### On a notification of two copies

This round answers T5 and B1 above again. A subscription's state has no types, and each copy of a
notification has its own. So a message generated twice is given, over one subscription, a notification
of each of its two types on the C# and Rust sides, and the three sides tell a message by its full name.
Each objection was played before its answer.

| Objection                                                                                                                                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. A second side that asks for something else is no longer refused: it hears what the first asked for, in silence, and no document says so | Accepted in part. Verified on C# and Rust: the server is asked for `customer 1` alone, and the second side hears `an order of customer 1`. This record, the CHANGELOG, the matrix, the three READMEs and the doc comments say that the first to register asks for both and that what the other gives goes nowhere, and the twin tests read what the server was asked. Refused: that no document said it, since the draft of this record had "The first callback registered on any copy subscribes, with its own copy's request"; and that one author holds both callbacks today, since two client sides built apart over one generated type already share a subscription, as `ServiceManager.GetNotification` gives the same notification for the same types. Revised below, on a different request: the second side is refused |
| T2. On TypeScript the difference is wider than what is heard: the first's codec writes the second's request, and its rules judge it         | Accepted. Verified: a field the second's version adds, set to `utc`, reaches the server empty. The open row of the matrix names the request, its rules, the answer, the notifications and `unsubscribe`, and one test a side plays the request, the rules and the notification. Revised below, on the TypeScript side's own codecs, and on each side's own rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| T3. On Rust, two `DynamicCodec` of one message over two pools are one type, so the second is given the first's copy                         | Accepted. Verified: the later version is refused with `not its message` where it registers first, and hears its message without its field where it registers second. A copy is the same when its types and its codecs' pools are, and each pool has its copy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| T4. A copy that reads what another refuses contradicts spec 17.2, item 3, "no callback hears it", and no step tells the failure             | Accepted. The behaviour stays, and the sentence says "no callback it was read for hears it", which is true of the three sides. Debugging 4.2 gives a notification heard one step, the first reading that succeeds. The matrix's open row has the TypeScript side's two cases, played by one test: what the first refuses reaches nobody, and what it reads reaches a side whose codec would refuse it. Revised below, on the TypeScript side's own codecs                                                                                                                                                                                                                                                                                                                                                                       |
| T5. On C#, the service manager asked for the notification refuses the second copy, whose serializer hides its codecs                        | Accepted. Verified. `NotificationCodecs` is a serializer made of the three codecs, which generated client sides use as well, and it takes the place of an internal class and an internal interface. A serializer written by hand stays told by its types, in the matrix's platform row. Revised below, in the second round                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| T6. Two packages of two releases of a contract still fail, since the revision has moved, and no document says it                            | Accepted in part. Verified on C# and Rust. This record, the CHANGELOG and the matrix say "at one revision". Refused: that the question is open. Spec 16.7 has a side declare "each service at one revision, for as long as it runs", and the TypeScript side, which this change leaves as it is, refuses another revision too. Revised below, in the second round                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| T7. C# and Rust call the callbacks copy by copy, and TypeScript in the order they registered. One list is as small                          | Accepted. Verified: 2, 4, 1, 3 against 1, 2, 3, 4. The shared part keeps one list, each callback with the copy that reads for it, and one twin test a side plays the order. The whole state machine is out of the generic class on both sides. On Rust, a callback that takes another away as it hears acts alike whichever copy that one is of                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| T8. Rust's cost for one copy is read, not measured                                                                                          | Accepted. Measured: 11 allocations and 457 bytes for one callback, against 10 and 361 before the change. One copy now has a path of its own, at 10 and 345, and 16 and 555 for three callbacks against 16 and 587. The clone made for a trace nobody hears is gone, which this record says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| T9. As the last callback leaves, the first copy asked for reads, though nobody ever registered on it                                        | Accepted. Verified on Rust, and on C# by the test written for it. The copy that subscribed reads, and one twin test plays it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| T10. The CHANGELOG says a dropped Rust client frees its callbacks, and a callback registered stays until the client is disposed of          | Accepted. Verified: 1 still held without a `dispose()`, 0 with one, before the change and after. The line says that the notifications asked for go with their codecs, and a callback registered once the client is disposed of                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| T11. The doc comments of `PayloadCodecs` still say that `ProtoCodecs` is made by `PayloadCodecs.Of`                                         | Accepted. Both say what holds. A required field that one version has and the other lacks is the program where one copy reads and the other refuses, and the tests of T4 play it on the TypeScript side                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Judged: the notification, the service manager and the payload codecs of the C# and Rust sides, `RouterClient.cs`,
`ProtoCodecs.cs` and `bead-protobuf/src/codec.rs`, `service-manager.ts` and `notification.ts` as they stand, the
tests of the three sides, spec 11, 16 and 17, debugging 4, `docs/support.md`, `CHANGELOG.md` and this record, at
`087cb3af0`; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

The second round, on the code of the first:

| Objection                                                                                                                                              | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1. A program with one copy sees a change of order: the callbacks are listed before the notification is read and traced, where they were listed after  | Accepted in part. Verified on C# and Rust: a callback was called after its `Unregister` had settled, one that a `debug` listener took away was called, and one it registered was not. On C#, every callback was called after `Dropped` was told. The callbacks are listed once the notification is read and traced, and one twin test a side plays it. Refused: that a connection dropped while the payload is read reaches a Rust client. Its router hands a notification and drops it in turns of one owner, so the two never cross |
| U2. On Rust, a program that loads its descriptors where it uses them, over one client that lives, keeps a descriptor pool and three codecs at each ask | Accepted. Verified: 100 client sides built and dropped over one client kept 100 pools, where one was kept before the change. As another copy is asked for, those nothing holds any more are let go of. Two pools are kept, or three where each side registers. It is a bound on a list the change adds, with no state of its own. Revised below, in the third round                                                                                                                                                                   |
| U3. `NotificationCodecs` need not be public, and nothing Bead writes gives it to a manager                                                             | Accepted, and revises round 1 (T5). A service client reaches the codecs through its descriptors. The class is internal, as `ClientCodecs`, `ServerCodecs` and `ServerNotificationCodecs` are. A notification asked of the C# service manager with a second copy is refused, an open row of the matrix with its test on each side                                                                                                                                                                                                      |
| U4. The second registers and waits, the first's own caller cancels, and the second fails too. No text says so                                          | Accepted. Verified on the three sides. Two callbacks of one copy share that outcome before the change too, by reading. This record and the three READMEs say it, and one twin test a side plays it: the second fails, then asks anew by its own request                                                                                                                                                                                                                                                                               |
| U5. Where two copies refuse and a third reads, Rust reports the failures in the order the copies registered, and C# does not                           | Accepted. Verified: 1, 2 against 2, 1. C# reports them in the order they registered. Where none reads, both sides report the first's last, since the router reports it                                                                                                                                                                                                                                                                                                                                                                |
| U6. T8 gives the cost of a notification heard, and not what a registration costs                                                                       | Accepted. Measured, for a callback that joins a subscription: 1 allocation and 40 bytes on Rust before the change, 4 and 200 in the first round, 3 and 104 since the subscribing request goes without its box. On C#, 512 bytes, then 632. The rest is the cost of one list whose callbacks have no type, paid once a registration                                                                                                                                                                                                    |
| U7. A sixth defect is mended and told nowhere: on C#, `Unregister` took away the earliest registration of an equal callback                            | Accepted. Verified: `twice, between, twice` with the third taken away was called `between, twice`. The CHANGELOG tells it, and the test of a callback registered twice plays the order on each side                                                                                                                                                                                                                                                                                                                                   |
| U8. Spec 16.7 does not settle that another revision is refused: it says "SHOULD", and foresees a service at two revisions                              | Accepted, and revises round 1 (T6). The refusal is the service manager's own, on the three sides, and it stays. This record says that 16.7 recommends one revision                                                                                                                                                                                                                                                                                                                                                                    |
| U9. On C#, the refusal of a window below 1 names another parameter than before the change                                                              | Accepted. Played: `sharing`, where it was `made`, and a caller of `GetNotification` gives neither. It names `dependencies`, which the caller gave, and a test holds it. The CHANGELOG tells it                                                                                                                                                                                                                                                                                                                                        |

Judged: the patches of the first round, their notification and its service manager on the C# and Rust sides,
`is_same_schema` and `NotificationCodecs`, each against what `087cb3af0` does for a program with one copy, with
`notification.ts`, `service-manager.ts` and spec 16.7; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

The third round, on the code that answered U1 and U2:

| Objection                                                                                                                                                                                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1. U2 lets go of the copies on Rust alone. A C# program can load its types again, and its manager then keeps every copy, with its codecs and their assembly                                | Accepted, and revises round 2 (U2). Verified: an assembly loaded 5, 20 and 60 times over one client leaves 5, 20 and 60 in memory, until that client is disposed of. At `087cb3af0` the second load is refused, so no program that works there grows. This record says it, and an open row of the matrix, whose C# test holds that the copy is kept. A C# side that lets go of its copies is work ahead                                   |
| V2. The bound U2 gives, "Two pools are kept, or three where each side registers", is one notification's, and a service of several keeps more                                                | Accepted, and revises round 2 (U2). Verified: 60 client sides, each by a pool of its own and registering on one notification in turn, leave 3 pools where the service has 1 notification, 6 where it has 4 and 14 where it has 12. The number does not grow with the asks. It is reached as another copy is asked for: the pools of 60 sides dropped together all stay until then. This record says what one notification keeps, and when |
| V3. "The callbacks called are those registered once it is read and traced" is false for the first callback of a copy, registered while another reads, and the TypeScript side differs there | Accepted. Verified by one test a side: C# and Rust call it with the next notification, and TypeScript with the one being read. The behaviour stays, since a reading made for it would stand between the list of callbacks and their calls, which is U1. This record says it, and an open row of the matrix. Revised below, on the TypeScript side's own codecs                                                                            |

Judged: `NotificationShared.cs` on the C# side and `service/manager/notification.rs` on the Rust side, as the second
round left them, against what `087cb3af0` does for a program with one copy, with `notification.ts` and this
record; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

### On the TypeScript side's own codecs

This round brings the TypeScript side to the copies of the round on a notification of two copies. Each client
side writes and reads by its own codec, and the rules and the `unsubscribe` of an ask are its own. It
revises T2, T4 and V3 there, whose differences it closes. Each objection was played before its answer.

| Objection                                                                                                                                                                                                               | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. A serializer written in place loses its handle, where this record promised it one notification. Code that subscribes by its handle subscribes anew at each ask. C# and Rust take two codecs of one type as one copy | Accepted in part. Verified: ten asks send 10 subscribing requests and hear 39 of 50 notifications, against 1 and 48. The CHANGELOG's entry is `**Breaking:**` and says so, and this record says what C# and Rust do. A codec Bead makes in place is one copy again (T4). Refused: one copy for all the codecs that name nothing. It is not the rule of C# and Rust, which refuse a codec of another type ("refused when the codec's type differs", the matrix's row on an application's own codec). Between two versions written by hand it loses the field one adds, with no error, which was played too: the later side asked with `zone`, and the server was sent `{"a":1}` Revised below, on an application's own codec. |
| T2. A handle keeps the rules of its first ask until the collector takes it, so whether a side's own rules judge its request depends on when the collector ran                                                           | Accepted. Verified, also with no forced collection. A copy is its codecs, and a handle is a copy with the rules and the `unsubscribe` of its ask, so one made again is the same as the one that went. Two sides of one contract, the second alone with `validates: true`, are two handles of one copy, the second judged by its rules, and a notification read once. A `validate` or an `unsubscribe` written in place gives a handle at each ask too, which the CHANGELOG says. C# and Rust keep the first's, an open row of the matrix with two tests a side. Revised below, on each side's own rules                                                                                                                      |
| T3. Every copy is given the same `Uint8Array`, so a codec that transfers it or writes in it spoils what the next one reads, in silence                                                                                  | Accepted. Verified: the second side heard an empty text for `abc`. Where several copies read, each reads bytes of its own. A program of one copy copies nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| T4. `protoCodecOf` makes two functions at each call, so two codecs of one schema are two copies, and the assertion that held them to one was taken out                                                                  | Accepted. Verified: 2 readings and 2 failures reported, against 1 and 1. A codec's mark carries its schema beside its message's name, two functions of one schema are the same, and the assertion is back                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| T5. The CHANGELOG tells the loss as mended, and leaves out who asks for both and what the first callback of a second side hears. A doc comment is past its width, and opens on a rule that no longer holds              | Accepted. Verified: where the earlier version registers first, a `zone` the later one gives reaches the server empty. The entry says both, and the doc comment of `getNotification` says which asks give the same notification                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| T6. An application's own codec that asks first opens the notification to two messages, since the next asks are compared with it alone                                                                                   | Accepted. Verified: `Duration` was taken after `Timestamp`, and read each `Timestamp`. The manager keeps the first codec that names each payload, whichever ask gave it, and refuses the third in the words it has. C# compares with every copy                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| T7. Five rules the code keeps fall under no test, and one title says what its test does not show                                                                                                                        | Accepted in part. Verified: the five were taken out in turn, and 142 tests passed each time. Each has its test on the TypeScript side, the order of the failures in the one of a copy that does not read a notification. The title says that the collector lets go of a copy, and that test passes on Node 24.9. Not taken: the order as a twin. The C# and Rust tests of that title assert none (`[refused.clone(), refused.clone(), refused]` in `notification_copies.rs`), and holding it there is work ahead                                                                                                                                                                                                             |
| T8. What a second side costs is not told                                                                                                                                                                                | Accepted. Measured again on the final code, since each copy now has its bytes: 14 allocations and 969 bytes a notification for one copy, against 14 and 1,089 before the change, and 33 and 2,453 for two, against 18 and 1,377. This record gives both                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| T9. Two plain serializers that differ by a member under a symbol are one copy                                                                                                                                           | Accepted. Verified. Every member is compared, those under a symbol among them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Judged: `notification.ts`, `copies.ts`, `service-manager.ts`, `payloads.ts`, `router-client.ts` and
`router/types.ts` on the TypeScript side, their tests, `docs/support.md`, `CHANGELOG.md` and this record, against
`ServiceManager.cs`, `NotificationShared.cs` and `service/manager/notification.rs`, at `0a3b354e6` with the
draft's change; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

### On the TypeScript side's own codecs, a second round

This round met the code of the first one's answers. Each objection was played before its answer.

| Objection                                                                                                                                                                                                                                                                                                                        | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1. An ask costs much more than the draft says: it is compared with every handle that the collector has not taken yet, not with those still held. A serializer whose `encode` alone is written in place costs the most                                                                                                           | Accepted in part. Played again: 200 callers that each write an `unsubscribe` in place, all asking again every 16 ms, take 20 ms, with 4,963 handles compared, and 50 that write `encode` in place take 42 ms. The three functions are now compared before the members are listed, and those 50 take 1 ms or less. The rest of the cost stays: 100 of them, asking again with no pause, take 63 ms, and the 200 with an `unsubscribe` take 22. This record gives the cost, and the matrix's open row on a copy that nothing holds says what an ask is compared with. Not taken in this change: weak maps keyed on the functions, in place of the list of handles. They are another mechanism, by which a plain serializer that holds more than its functions is a copy of its own at each ask, and only an ask that writes in place gains from them ("Kept outside of what asks, the serializer is one copy", above) |
| D2. "The TypeScript side could not do the same" is false: weak maps keep the first ask's rules whatever the collector does, and hold a serializer written in place no longer than its functions. The rule it excuses sets this side apart, and costs notifications to code that writes a `validate` or an `unsubscribe` in place | Accepted in part, revises round 1, T2. Verified: with the first ask's rules, ten asks, each leaving then joining, send one request and hear 48 or 49 of 50, against 10 and 35 or 40. The sentence is gone, and this record says that the TypeScript side compares all that an ask gives. The rule of each ask stays. Under the first ask's rules, a side with `validates: true` that subscribes has its request sent unjudged, and its peer refuses it, where spec 18.2 lets an application ask that a value its rules refuse "fails its call before anything goes". The difference with the C# and Rust sides is an open row of the matrix. Revised below, on each side's own rules                                                                                                                                                                                                                                |
| D3. Two plain serializers of different members are one copy, where the later one holds a member left undefined and the earlier one another in its place. The second side then reads by the first's                                                                                                                               | Accepted, revises round 1, T9. Verified: a reading cut to the first's `limit` gave the second `ab` for `abcdef`, with nothing reported. A member is the same only where both hold it, and the test of an application's serializer has the case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D4. While the last callback leaves, a later registration can ask in place of the first. The server is then asked for what the later one wants, and the first resolves over it                                                                                                                                                    | Accepted. Verified on TypeScript, and on C#, where the later one asked 199 times in 200. The Rust side was right: it decides as the registration is made. The two others now decide so too, and the request alone waits for the leave. The test of a registration made while the last one leaves says who asks, on the three sides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| D5. Four texts say less than what holds, or something else                                                                                                                                                                                                                                                                       | Accepted, revises round 1, T1 and T2. The CHANGELOG and the documentation of `getNotification` say that a codec of Bead's for another payload is refused, also after an application's own codec asked first. The documentation of `unsubscribe` says that it is called where its own ask subscribed. In T1, the Rust side refuses a codec of another type, and the C# side one of another value type. In T2, the second side is judged by its rules where it subscribes                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| D6. A rule falls under no test: that a request which subscribes binds the copy its router holds                                                                                                                                                                                                                                  | Accepted. Verified: 1829 tests passed without it. The test of a router and the copies of a notification now holds it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Judged: `notification.ts`, `copies.ts`, `payloads.ts`, `service-manager.ts`, `router-client.ts` and
`router/types.ts` on the TypeScript side, their tests, `docs/support.md`, `CHANGELOG.md` and this record,
against `NotificationShared.cs`, `ServiceManager.cs` and `service/manager/notification.rs`, at
`0a3b354e6` with the first round's change; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

### On the TypeScript side's own codecs, a third round

This round met what a leave and a drop do to a registration, on the three sides. Each objection was played
before its answer, but where it says that it was read.

| Objection                                                                                                                                                                                                                                                                                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1. On the TypeScript side, a second drop brings the silent loss back. A registration dropped under way clears the mark that the next request waits by, also when that mark is by then another registration's. A callback is then told that it is registered, no request goes, and it hears nothing | Accepted. Verified: 40 to 88 of 576 registrations lost over the tests' router, and one of 48 timings over a real WebSocket. Each registration now clears its own mark alone, as on the Rust side, and none is lost. The C# side never had it, 0 of 300 rounds. One test plays it on the three sides, and it fell on the TypeScript side alone                                                                                                                                                                                                                                                          |
| T2. On the three sides, a callback registered while the last one leaves hears the subscription being left, before it is told that it is registered. With two codecs, that of the callback which has not asked yet reads it                                                                          | Accepted, revises round 2, D4. Verified on the three sides, the codec's part on the TypeScript side, where the change had made it. Nobody hears what comes during the leave now, and the copy that subscribed reads it. The remedy proposed left a part on the C# side, whose callbacks run apart from the router's turns: with a callback that blocks, a notification of the first station was heard by the callback of the second, once registered. The router now drops a notification whose turn comes after the end of its subscription, and one read as its subscription ends is heard by nobody |
| T3. A registration dropped between its router's registration and its request fails as a programmer's error, and the reason for leaving it so is false: only that error has to give way to the drop, and a server's refusal stays                                                                    | Accepted, by a simpler rule than the one proposed. Verified: 2,281 of 20,000 registrations that cross a replaced connection on the C# side, and none after. When the request is refused as a programmer's error and the router no longer holds the notification, the registration fails as disconnected. The TypeScript side has no such window over Bead's router, and has the rule for a router written by hand. One test on the three sides also holds that a server's refusal stays, and a programmer's error with nothing dropped                                                                 |
| T4. A leave that never settles also outlives a new connection, and a registration that waits for it is bounded by neither its timeout nor its signal. No text says so                                                                                                                               | Accepted. Verified on the three sides. The documentation of `unsubscribe`, the CHANGELOG and this record say it. Bounding that wait takes one that a drop or a signal can end, a mechanism of its own                                                                                                                                                                                                                                                                                                                                                                                                  |
| T5. Two sentences about a drop told late are false. Over Bead's own router, a program that registers two notifications again as the first drop is told has the second dropped again. And over that router, no drop can be told after the new registration has settled                               | Accepted. The first is verified over a real WebSocket and on the C# side, 1,000 times of 1,000. The documentation of `dropped` says to register each notification again as its own drop is told. The second was read: the turn that tells the drop is also the one that would read the answer                                                                                                                                                                                                                                                                                                          |
| T6. What is left to do is written nowhere, and the patch kept for the weak maps no longer applies once T2 is mended                                                                                                                                                                                 | Accepted. What the change leaves to do is listed with it, and that patch is cut again over it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Judged: `notification.ts` on the TypeScript side, `NotificationShared.cs` on the C# side and
`service/manager/notification.rs` on the Rust side, their tests, `CHANGELOG.md` and this record, against the
three routers, at `0a3b354e6` with the second round's change; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh
effort.

### On the TypeScript side's own codecs, a fourth round

This round read the C# code of the third, and asked whether one object for each subscription would do better than
the marks. Each objection was played before its answer, but where it says that it was read.

| Objection                                                                                                                                                                                                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. The third round's patches make the C# HTTP gateway lose the last events of a stream. The router no longer triggers what waits once a subscription has ended, and the gateway writes the end of its stream behind what waits. The conformance file `transcoding.json` falls, and two tests of the gateway fall now and then | Accepted, revises round 3, T2. Verified: the conformance file passed 0 of 5 runs, and 5 of 5 on the released source. The router now triggers what came before the end. The file passes 5 of 5 and the gateway's 145 tests pass, three runs of three. A test beside the router triggers a notification written by hand, as the gateway's is                                                                                                                                                                                                                                                                                                                       |
| T2. On the C# side, a callback still hears the subscription left: between the router's question and the notification's lock, a leave and a registration can both fit, and no thread has to be suspended for it                                                                                                                 | Accepted, revises round 3, T2, which said that nobody heard it. Verified: 36 of 1,725,821 rounds. The router now binds its call to one subscription, which has its own callbacks, and none of 4,663,762 rounds heard another                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| T3. On the C# side, what a server sends right before it ends a subscription, or before the connection goes, never reaches the callbacks. The released version lost it too and told an error; the change took the error away                                                                                                    | Accepted. Verified: both of two last notifications were heard in 11 of 600 rounds before a failure and 170 of 600 before a close, and in every round now. No sentence of the specification says what a callback hears by then, so the answer rests on the loss and on the two other sides, which hear both. One test holds it on the three sides                                                                                                                                                                                                                                                                                                                 |
| T4. One object for each subscription, which has its callbacks, its copy, what it has under way and its `unsubscribe`, is simpler than the marks on the C# side, and removes this class of defect there. On the TypeScript and Rust sides it is not simpler, and mends nothing                                                  | Accepted. On the C# side the marks go: 848 lines of code against 851, 6 states, the list of copies apart, against 7 and 2 more for each registration, and no rule left in the router but the call it binds. On the TypeScript side it was written and played: 296 lines against 292, 7 states against 6 and 1 for each registration, and the same results. On the Rust side it was judged by reading, and by the test of T3, whose two ended cases pass there with no change. The defects came from the queue between the C# router and its callbacks. The two other sides call a callback in the turn that reads, so they have no such queue and keep the marks |
| T5. On the C# side, a leave that crosses a notification is told as a programmer's error, though the program did nothing wrong                                                                                                                                                                                                  | Accepted. Verified: 363 in 45 seconds, and none in 4,663,762 rounds with T4                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| T6. On the Rust side the same can be told, since a leave takes the notification from its router in one step and unbinds its call in a later one                                                                                                                                                                                | Accepted, and mended here. It was only read; played, it is told each time that a notification comes between the two steps. The router drops it in silence when it no longer holds the notification, as the two other sides do                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| T7. On the C# side, the rule for a refused request also hides an `InvalidOperationException` of the application's own codec, when its connection goes meanwhile                                                                                                                                                                | Accepted. Verified. The registration was dropped, so its error is true, and the next one shows the codec's. This record says it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| T8. The reasons do not say which defects the released version has, nor which part of the change is a fix alone                                                                                                                                                                                                                 | Accepted. The change's reasons say both                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Judged: `NotificationShared.cs` and `RouterClient.cs` on the C# side, their tests and those of the C# HTTP gateway,
`notification.ts` on the TypeScript side, `service/manager/notification.rs` and `router/client.rs` on the Rust side,
`CHANGELOG.md` and this record, at `0a3b354e6` with the third round's change; dissent by Opus 5.6
(`claude-opus-5-6`) at xhigh effort.

### On the TypeScript side's own codecs, a fifth round

This round read what the fourth added: the object for each subscription on the C# side, and the rule of the Rust
router. Each objection was played before its answer.

| Objection                                                                                                                                                                                                                                                          | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1. On the Rust side, a registration whose connection is replaced as it asks still sends its request on the next connection. It fails as disconnected, and the server keeps a subscription that nobody holds. The texts of the change say that it asks for nothing | Accepted, revises round 3, T3, which mended the error alone. Verified, and on the released version. The router read on its caller's thread whether it held the notification. It now reads it again as the request has its turn, and refuses the call with nothing sent. One test holds it on the three sides. It passes on the C# and TypeScript sides without a change there                                                                                                                                                                                                                                |
| T2. On the C# side, a subscription that an application makes by hand, once Bead's own was left or refused, loses every notification with nothing told. The fourth round's object makes it                                                                          | Accepted, revises round 4, T4. Verified: the router bound the call to the subscription that was over. A subscription that is over now gives way as what it had under way settles, in the same hold of the lock, and a branch of the registration goes. One test on the three sides plays both cases, and falls on the C# side alone                                                                                                                                                                                                                                                                          |
| T3. On the C# side, a notification that comes between a subscription's answer and its end is still lost, and now in silence, since the registration that fails takes its callback away                                                                             | Accepted, revises round 4, T3, whose "every round" was true of a registration already settled. Verified: 517 of 600 rounds heard both before a failure, and none of 100 with callbacks that were busy. All hear both now. The remedy proposed kept the callback once the request was answered. It is kept once the request went, so an answer that its codec does not read loses nothing either, as on the two other sides. Kept always, a callback of T4's case heard one notification twice in 50 rounds of 50, so one whose request never went is still taken away. The object then has one state more, 7 |
| T4. On the C# side, a callback registered as another notification is told dropped can join a subscription that is no longer held and not yet dropped. The program hears one notification twice, and that registration fails                                        | Accepted, and not mended here. Verified: 42 of 500 rounds, and none of 50 with callbacks that were busy. The released version had it more often. `Dropped` told behind what waits for the callbacks closes it, which is a change of its own. The matrix's open row and the CHANGELOG say it                                                                                                                                                                                                                                                                                                                  |
| T5. On the C# side, a notification left keeps the answer that subscribed it, and the application's `unsubscribe`, until the next ask                                                                                                                               | Accepted. Verified. T2's remedy lets go of both, and a test holds it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| T6. On the Rust side, no test holds either half of the rule that the fourth round added to the router                                                                                                                                                              | Accepted. Verified: 1361 tests passed with either half taken out. A test now falls for each half, and for the whole rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| T7. On the Rust and C# sides, a call already queued as its connection is replaced still goes on the next one, and fails as disconnected. One that subscribes leaves the server a subscription that nobody holds                                                    | Accepted, and not mended here. Verified on scripted transports, and on the released version. A call has to be told from those of the next connection, a mechanism of its own. A new open row of the matrix says what each side does, with a test a side                                                                                                                                                                                                                                                                                                                                                      |

Judged: `NotificationShared.cs` and `RouterClient.cs` on the C# side, `router/client.rs` and
`service/manager/notification.rs` on the Rust side, `notification.ts` on the TypeScript side, their tests,
`CHANGELOG.md`, `docs/support.md` and this record, at `0a3b354e6` with the fourth round's change; dissent by
Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

### On the TypeScript side's own codecs, a sixth round

This round read what the fifth added to the C# notification and to the Rust router. Each objection was played before
its answer, but for S5, which was read.

| Objection                                                                                                                                                                                                                                    | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1. On the Rust side, a call that subscribes and whose connection closed before its turn fails as a programmer's error and is counted nowhere. It failed as disconnected and counted `closed` in the released version, as debugging 9.7 asks | Accepted, revises round 5, T1. Verified: the outcome depended on which of two turns came first. The check stays in the request's turn, and gives the call a refusal as disconnected, which the requester counts `closed` with nothing sent. The turn cannot tell a notification that went with its connection from one that the application let go of by hand since the call was made, so that call fails the same way. The C# side has refused both as a programmer's error since the released version. A new open row of the matrix says so, with a test a side |
| S2. On the C# side, a callback told late that it is registered loses what came for it, in silence, when its subscription was asked for again meanwhile                                                                                       | Accepted, revises round 5, T3. Verified: of two notifications with two callbacks each, one callback in four heard nothing, and no error was told. The callback read a mark that the later request had set back. One whose own request was answered now keeps its place without reading it. A test falls without the condition                                                                                                                                                                                                                                     |
| S3. On the C# side, a registration is told that it was refused before its subscription gives its place up                                                                                                                                    | Accepted, revises round 5, T2, whose hold of the lock left the caller's outcome out. Verified with a pause between the two lines, with two outcomes for a caller that then subscribes by hand. Its registration fails as already registered, and takes the caller's own subscription away. Or it succeeds, and its callback never hears anything, with no error. The caller is now told in the same hold, and what triggers a notification is read under that lock. With the pause kept inside the hold, neither comes. No test falls without a pause             |
| S4. On the C# side, a callback registered once the application let go of the notification by hand hears what waited for the subscription before, also when its registration fails. This record says that nobody else hears it                | Accepted, and the code is not mended here. Verified. The released version did the same when the registration succeeded. The callback hears a true notification of its procedure, and nothing is lost. To set the mark back at the answer would lose what a server sends ahead of its answer, which spec 11.4 allows, and one object for each request is a mechanism of its own. This record, the CHANGELOG and the matrix's open row on a drop say it, with a test                                                                                                |
| S5. The documentation of `INotification.Register` ties what a callback can still hear to a `DisconnectException` alone                                                                                                                       | Accepted. The mark is set before the request goes, so a server's refusal, a timeout and an answer that does not decode keep the callback too. The documentation says "whatever the failure"                                                                                                                                                                                                                                                                                                                                                                       |
| S6. On the three sides, a notification let go of by hand while its call waits for the connection to authenticate still subscribes, and nothing holds it                                                                                      | Accepted, and not mended here. Verified on the three sides, which do the same. By reading, so does the released version. Only an application that uses the router by hand meets it, since Bead's own layers cancel the call. The three sides need it together, in a change of its own                                                                                                                                                                                                                                                                             |

Judged: what the fifth round added to `NotificationShared.cs` and `Notification.cs` on the C# side and to
`router/client.rs` on the Rust side, their tests, `CHANGELOG.md`, `docs/support.md` and this record, at `0a3b354e6`
with the fifth round's change; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

### On a subscribing call whose connection closes before its turn

This round read one commit, which had the C# side fail such a call as disconnected when its notification was held as
the call was made. The commit is taken back. Each objection was played again before its answer.

| Objection                                                                                                                                                                                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. On the C# side, a leave made ahead of the call, neither waited for, now reads as a closed connection: a `DisconnectException`, counted `closed`, on a connection that is open           | Accepted, revises round 6, S1. Verified, and also from an application's thread with an idle router. On the C# side a leave has its turn later than it is asked, so what the router holds as the call is made is behind what the application asked for. The commit is taken back, and the open row of the matrix returns. To mend it, the router has to know which notifications it ended itself, a mechanism of its own. One test on the three sides holds the leave made ahead of the call, and falls on the C# side with the commit                                                        |
| T2. On the C# side, the call still fails as a programmer's error when its registration was not waited for                                                                                   | Accepted, and not mended here. Verified, with the commit and without it. T1's row covers it, and the same mechanism mends it                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| T3. The TypeScript side has the same defect for a call made within a listener of its router, and the commit removed the row that spoke of it                                                | Accepted, and not mended here. Verified: the call has its turn once the listeners were told. The row said that the TypeScript side has no such turn. It now says what that side does, with a test                                                                                                                                                                                                                                                                                                                                                                                            |
| T4. The C# gateway answers 500 where 502 is due, and reports an `InvalidOperationException` that the program did not make, when its connection closes between its registration and its call | Accepted in part, and mended on the three sides. Verified, and there before the commit, which only made it rarer. The TypeScript gateway did the same when the connection closed in one given turn, and the Rust one did with a pause between the two. A gateway now fails such a call as disconnected, as a registration already does. On the C# and TypeScript sides a test closes the connection between the two and falls without the change. Refused: that the commit cut it by about 21 times. Five runs of one stress gave a cut of between 2 and 21 times, so no text gives a figure |
| T5. On the C# side, a notification let go of by hand right behind the call does not fail it as disconnected, as this record says: the call goes, then it is cancelled                       | Accepted, revises round 6, S1. Verified on the three sides. The TypeScript side does as the C# one, and the Rust side sends nothing. This record says so, and a new open row does, with a test a side                                                                                                                                                                                                                                                                                                                                                                                        |
| T6. The commit's own test passes without the refusal that the commit adds, since its transport is closed                                                                                    | Accepted. Verified. The test goes with the commit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| T7. When the connection is replaced and its transport would carry a credential in the clear, the C# and Rust sides give the two refusals in opposite orders                                 | Accepted for the commit, and it goes with it: the C# side refuses the call before either check. Debugging 9.6 gives the two no order. The change that closes the row has to settle one                                                                                                                                                                                                                                                                                                                                                                                                       |
| T8. A subscription that its server ended just before the call's turn also reads as a closed connection, and nothing says so                                                                 | Accepted. Verified. Without the commit the C# side refuses it as a programmer's error, and the Rust side fails it as disconnected. This record says it, and the documentation of `RouterClient.Request` says what a notification no longer held gives                                                                                                                                                                                                                                                                                                                                        |

Judged: `RouterClient.cs`, `RouterCore.Requester.cs`, `RouterTypes.cs` and `HttpGateway.cs` on the C# side,
`router-client.ts` on the TypeScript side, `router/client.rs` on the Rust side, their tests, `CHANGELOG.md`,
`docs/support.md` and this record; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

### On each side's own rules

This round brings the C# and Rust sides to the rule of the TypeScript side: the rules, the fail-fast setting and the
`unsubscribe` of an ask are its own. It revises T2 of the round on a notification of two copies, and T2 and D2 of the
first two rounds on the TypeScript side's own codecs, where those two sides keep the first's. Each objection was played
again before its answer, but for T6 and T7, which were read.

| Objection                                                                                                                                                                                                                            | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1. The draft moves the codecs to the handle with the rules. The asking handle's codec writes the request and reads the answer, and the first ask's reads the notifications. A notification heard before is then lost on C# and Rust | Accepted. Verified on both sides: two codecs of one type write two forms, and the server notifies in the form it was asked in. The second side was asked for in v1 and heard the news. With the draft it was asked for in v2, and failed with `PAYLOAD_UNDECODABLE`. The codecs stay the copy's, for the request, its answer and the notifications. The handle has the rules, the fail-fast setting and the `unsubscribe`. The draft moved the codecs so that a C# serializer that checks its value in `Encode` kept its check. That check is still not run where another serializer of its types asked first, as before this change, and this record and the matrix say so. A copy for each codec, as on the TypeScript side, would run it. It is another rule for what a copy is: the C# and Rust sides have the types, and tell their copies by them. Revised below, on an application's own codec. |
| T2. On the Rust side, an `unsubscribe` that panics leaves the notification stuck. The other side's leave is told that the router was disposed, and every later registration waits for ever                                           | Accepted. Verified, whether it panics as it is called or later, before this change as in its draft. The leave now runs it as every other call into the application is run, so its panic is its throw ([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)): the leave fails with `an unsubscribe panicked: …`, the call is cancelled and the next registration asks. C# and TypeScript already recovered. One test a side holds it                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| T3. On the C# side, asks for a handle cost the square of their number under the manager's lock, and the reason for setting a hash aside is false                                                                                     | Accepted in part. Verified: 10,000 asks that write an `Unsubscribe` in place took 4.5 s, and 10,000 closures of one method have 9,997 hashes, so the draft's reason is gone. This record gives the cost, and the open row of the matrix says what an ask is compared with. Refused in this change: a table by hash, swept as it grows. An earlier round kept its like out of the TypeScript side: "They are another mechanism" (D1 of the second round on the TypeScript side's own codecs). Both sides keep the comparison                                                                                                                                                                                                                                                                                                                                                                            |
| T4. The Rust copy keeps the first ask's rules after nothing can use them                                                                                                                                                             | Accepted. Verified: with that handle dropped and another of the same codecs alive, what its `validate` held stayed. The copy now keeps the codecs alone, and the test of a client dropped watches the rules, the `unsubscribe` and the codecs apart. On the C# side the first handle, with its rules, lives as long as the notification, which holds it for its router, as before                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| T5. On the C# side, a callback that listens does not hold its handle, and the draft's test would pass either way                                                                                                                     | Accepted. Verified: the handle was collected while its callback listened, so an equal ask was given another object. A callback now holds its handle, as on the TypeScript side, and the test watches both handles                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| T6. The three tests that share the title of the rule hold different things, and fail-fast by ask is shown on the Rust side alone                                                                                                     | Accepted. Verified by reading. On each side the fail-fast ask now subscribes first, the test reads what its rules were given, and the next subscription goes by another ask. The TypeScript fixture did not run the rules it was given, and now does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| T7. This record does not say whose rules refuse a registration that joins, and the documentation of `Unsubscribe` on C# and `unsubscribe` on Rust does not say when it is called                                                     | Accepted. A registration that joins a request fails as that request does, by the rules of the side that asked. The two comments say that it is called where its own ask subscribed, by the last callback out of whichever ask                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Judged: `Notification.cs`, `NotificationShared.cs`, `ServiceManager.cs`, `ServiceProcedures.cs` and `ProtoCodecs.cs` on
the C# side, `service/manager/notification.rs` on the Rust side and `notification.ts` on the TypeScript side, their
tests, `CHANGELOG.md`, `docs/support.md` and this record, at `9ca322bfd` with the draft's change; dissent by Opus 5.6
(`claude-opus-5-6`) at xhigh effort.

A second round, the last, met the code of T1's and T2's answers, which no dissenter had read, and had no objection
to it. Random scripts of asks, registrations, answers, refusals, leaves and notifications were played on the three
sides, 400 for each case, one operation at a time. The sides that a case applies to told the same events. Asks made
at once, from several threads on the C# side and several tasks on the Rust side, each kept their own rules and
`unsubscribe`. Eight lines of the answers on the C# side and five on the Rust side were undone one by one, and at
least one test failed each time.

Judged: `Notification.cs`, `NotificationShared.cs`, `ServiceProcedures.cs` and what `ServiceManager.cs` does with a
notification on the C# side, `service/manager/notification.rs` on the Rust side, the tests of the three sides,
`CHANGELOG.md`, `docs/support.md` and this record, at `9ca322bfd` with the first round's change; dissent by Opus 5.6
(`claude-opus-5-6`) at xhigh effort.

### On an application's own codec

This round brings the C# and Rust sides to the rule of the TypeScript side: a codec that an application writes is a
copy of its own, told by its identity. It revises the answers that kept the first of two codecs of one type for both:
T1 of the first round on the TypeScript side's own codecs, for what it says of those two sides, and T1 of the round on
each side's own rules, which refused a copy for each codec. The codec that subscribes reads what its request brings,
as that answer asks. A copy that joins can lose what it heard before by the first's codec: the router reports each
notification that its codec refuses, and nothing tells of one that it misreads. Each objection was played again
before its answer.

| Objection                                                                                                                                                                                                              | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. A second ask that heard the right value now hears a wrong one, with nothing told. The draft says that two codecs whose forms differ no longer both hear                                                            | Accepted in part. Verified: one codec writes degrees Celsius and the other Fahrenheit, and the server sends 100 in the first's form. Both heard 100 on the C# and Rust sides. The second now hears 37.8 there, as on the TypeScript side, with no error. The CHANGELOG says so, and that the value heard before was right. Refused: that this record leaves the silence out. It says of what a codec reads that "Bead cannot tell that another form was meant, and reports nothing". A report as a copy joins is not taken: it would also be told to a program whose codecs are of one form and written in place |
| T2. A copy that joined stays deaf once the one that subscribed has left, which no text says, and this record says that the loss does not come back                                                                     | Accepted. Verified on the three sides: five notifications, none heard by the one that stays, five errors reported and one request. The C# and Rust sides heard all five before. This record says how long it lasts and what ends it, and so does the CHANGELOG. One test a side holds it, up to the request that the copy sends in its own form as it registers again. For a copy that stays to subscribe anew by itself is another mechanism on the three sides, and is not taken here                                                                                                                          |
| T3. The cost was measured for asks that keep nothing. For asks that listen, each by a codec written in place, a notification costs the square of their number on the C# and Rust sides                                 | Accepted. Verified with 8,000 callbacks: 650 ms and 980 MiB on the C# side, and 640 ms on the Rust side, not optimized, against 9 ms on the TypeScript side. Both sides now find a copy by its key, as the TypeScript side does: 19 ms and 4 MiB on the C# side, 23 ms on the Rust side. Each copy still reads the notification, and the CHANGELOG and the matrix say so                                                                                                                                                                                                                                         |
| T4. One of Bead's codecs in an `Arc` passes the refusal kept for Bead's codecs, and misreads in silence                                                                                                                | Accepted. Verified: after JSON of a string, the text codec is refused, and in an `Arc` it was taken. Its callback then heard `"tick"` with the quotes and no error. A codec that Bead makes now gives its type through the `Arc`, and the ask is refused. One test holds it, and falls without the change. No released program does this, since an `Arc` is a codec from this change on                                                                                                                                                                                                                          |
| T5. On the Rust side, each client side of one descriptor is a copy, where the two others have one, and neither the matrix nor a test says so. An `Arc` made at each ask also adds a copy to a codec that holds nothing | Accepted. Verified: five client sides read a notification five times, against once before. What each hears is right, so the cost alone differs. Nothing in Rust imposes it, so it is an open row of the matrix, with one test a side. This record and the documentation of `PayloadCodec` say it too, and that one `Arc` cloned makes them one. An `Arc` does not compare what it holds: two types that hold nothing are one type in an `Arc<dyn PayloadCodec>`                                                                                                                                                  |
| T6. "A codec that an application writes in place is another at each ask" does not hold for every codec, and the CHANGELOG reads as if the C# side had refused a second type of codec                                   | Accepted. Verified on the C# side: two asks with lambdas that capture nothing are given one handle, and with lambdas that capture a local, two. This record gives the two exceptions, and the CHANGELOG names the Rust side alone                                                                                                                                                                                                                                                                                                                                                                                |

Judged: `PayloadCodecs.cs`, `Notification.cs`, `NotificationShared.cs` and `ServiceManager.cs` on the C# side,
`envelope/payloads.rs`, `service/manager/notification.rs`, `service.rs` and the `codec.rs` of `bead-protobuf` on the
Rust side, `notification.ts` on the TypeScript side, their tests, `CHANGELOG.md`, `docs/support.md` and this record, at
`6a2cae4fc` with the draft's change; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

### On an application's own codec, a second round

This round met the code of two of the first one's answers: T3, the copy found by its key, and T4, what tells a codec
of Bead's in an `Arc`. Neither had been read by a dissenter. It found nothing in the first: 3,000 notifications, with
callbacks that come and go while one is read, were heard as a plain list says, on the C# and Rust sides. Each
objection was played again before its answer.

| Objection                                                                                                                                                       | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1. Two lines of the answer to T4 are held by no test: an `Arc` that gives the message of its codec, and a `ProtoCodec` that is the same as another of its type | Accepted, revises round 1, T4, which said that one test holds its answer. Verified: with either line cut, a new test fails and the others pass. Without the first, the other copy of a message is refused in an `Arc`. Without the second, two client sides of one generated descriptor report twice a notification that they do not read. The first test is of the Rust side alone, since the two others have no `Arc`. The second is on the three sides |
| U2. On the C# side, keeping a serializer outside of what asks does nothing for one that is a struct                                                             | Accepted. Verified: one kept in a static field and asked with twice gives two handles, and five callbacks read a notification five times, against one handle and one reading before. It is boxed into another object each time it is given. The CHANGELOG, the documentation of `GetNotification` and this record say to make it a class                                                                                                                  |
| U3. On the Rust side, an `Arc` around the codec of the notifications alone does not give one reading for every ask                                              | Accepted. Verified: with the codecs of the request and of its answer cloned as values, two asks read one notification twice. A copy is its three codecs. The CHANGELOG, the documentation of `PayloadCodec`, the matrix and this record say so                                                                                                                                                                                                            |

Judged: `NotificationShared.cs` on the C# side, `envelope/payloads.rs`, `service/manager/notification.rs` and the
`codec.rs` of `bead-protobuf` on the Rust side, their tests, `CHANGELOG.md` and this record, at `6a2cae4fc` with the
first round's change; dissent by Opus 5.6 (`claude-opus-5-6`) at xhigh effort.

### On a different request

A registration whose request differs from the one that subscribed joined it, and its callback heard what the
other had asked for, with no error. It is now refused. The user settled four things before the round: refusal
is the default on the three sides, the error is typed and the client's own, the request's message alone is
compared, and an option joins whatever is held. Each objection was played again before its answer.

| Objection                                                                                                                                                               | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. Two registrations of the same bytes still join, with nothing told, for two different people: the client's default credential changed between them                   | Accepted in part. Verified: the first person's credential alone is presented on the three sides, and on TypeScript and C# the second person's callback hears what the first was allowed to. The draft said that a server sees nothing but the bytes compared, which is false, and this record says that the message alone is compared. The remedy proposed compares the credential's bytes. It is refused as it stands, since it refuses a renewed token of the same person, whose calls are of one session "whatever token each presented" (spec 11.3) and whose subscriptions a renewed credential keeps (spec 13.10). What to compare beside the message was put to the user |
| T2. The draft reads `credential: none` as another session, and would refuse an equal request                                                                            | Accepted. A call that presents none runs in its connection's session (spec 11.3, 13.1), so with no default the two are one request. The comparison is left out, and the doc comments that said otherwise are corrected on the three sides                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| T3. The callbacks of a notification let go of by hand hear what the next, different request asks for                                                                    | Accepted. Verified on the three sides: a callback of station 1 heard station 2. A different request now subscribes without them, and the same request keeps them. One test a side holds it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| T4. The rules judge another value than the one sent, when the caller changes its request while the registration waits                                                   | Accepted. Verified on TypeScript and C#: a refused request went, and a valid one was refused. The request is now judged and copied for the trace as it is written, since the trace told the changed value too. A Rust registration owns its value, so nothing changes it                                                                                                                                                                                                                                                                                                                                                                                                        |
| T5. The TypeScript prototype breaks a serializer that is an object of a class with a state of its own                                                                   | Accepted. `encode` is called on its serializer. The test of an application's serializer, a class with a private field, already held it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| T6. Two C# tests are listed as joining another request, and their requests are the same                                                                                 | Accepted. Both write `null` in JSON. They keep their registrations, and count one more writing of a request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| T7. The error says that a different request subscribed, which is untrue of a first request cancelled and not settled, of one still under way and of a hold made by hand | Accepted. It says that the notification is subscribed, or being subscribed, and not by this request. The cancelled case is written in this record and the READMEs, and one test a side holds it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| T8. The comparison writes or orders every request at each registration, where most are the same bytes                                                                   | Accepted. The bytes are compared first, and put in order only when they differ at the same length                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Judged: `notification.ts`, `requester.ts`, `payloads.ts` and `records.ts` on the TypeScript side, `Notification.cs`,
`NotificationShared.cs`, `PayloadCodecs.cs` and `ProtoCodecs.cs` on the C# side, `service/manager.rs`,
`service/manager/notification.rs`, `envelope/payloads.rs` and the `codec.rs` and `records.rs` of `bead-protobuf` on
the Rust side, their tests and this record, at `392650fb1` with the draft's prototypes; dissent by Opus 5.6
(`claude-opus-5-6`) at xhigh effort.
