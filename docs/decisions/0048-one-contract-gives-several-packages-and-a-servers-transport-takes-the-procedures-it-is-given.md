# 0048 — One contract gives several packages, and a server's transport takes the procedures it is given

- **Status**: accepted
- **Scope**: the protocol, every side's server transports and the builder: in
  [`spec/spec.md`](../../spec/spec.md), 9.2's step 5 and its details, 9.11, 9.12, 15.1 and 15.14;
  in [`spec/debugging.md`](../../spec/debugging.md), 7.6, 7.7 and 8.3; in
  [`spec/transcoding.md`](../../spec/transcoding.md), 3.1, 11.1 and 12.1; the conversations'
  `procedures` beside `open`, their schema and their generator, and the exit of `spec/metrics.json`
  that counts a request its connection's transport does not take; each side's server transports'
  `procedures`, a broker's `proceduresByName`, the predicate `takesProcedure` and, on the C# and
  Rust sides, `NamesProcedures` and `names_procedures`, the join's forwarding of them, and the
  router's step 5; `beadc.yaml`'s `server`, `client` and `gateway`, each a selection of procedures,
  and `server.transports`; the builder's picks, its rules `SELECTOR_UNMATCHED`, `SELECTION_EMPTY`
  and `GATEWAY_EMPTY`; the generated `SERVED_PROCEDURES` and `ServedProcedures`, and the counter of
  the contract with generated code, 8. The layer a generated class stands on and the counter are
  [0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)'s;
  the builder, its outputs and its targets
  [0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)'s;
  the join [0062](0062-a-server-takes-several-transports-through-one.md)'s; the in-memory transport
  [0036](0036-an-in-memory-transport-connects-two-routers-of-one-process.md)'s;
  the gateway, its routes, its document and its HTTP client
  [0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)'s;
  the series a procedure takes [0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)'s; a
  broker's names [0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md)'s;
  what a procedure admits, the admission's
  [0010](0010-a-request-presents-a-credential-of-a-scheme.md) and
  [0034](0034-a-server-tells-each-access-it-refuses-never-the-credential.md); the Rust side's
  generated addresses, `bead_served.rs`, beadc's Rust target's
  [0051](0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md);
  the wiring that reads a transport's `kind`, `client.transports` and `wiring`
  [0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)'s.

## Context

**One `.proto` is one contract, and an application ships more than one package of it.** A worker
serves a service's orders, calls its readers over the gateway and hears its notifications; a page
calls one procedure alone; a server keeps its administration on one listener and its orders on
another. An output that writes a service's server class, its client class, its route table, its
document and its HTTP client whole ships what its package never calls, and a transport that reaches
every procedure its router answers shows the administration on the listener of the orders.

**What each side holds to build on.** Each router answers step 5 from its registry, asking the
transport's list too where it names one: the TypeScript side by `resolvers.hasService(serviceId)`,
or `hasServiceTaken` where its transport names procedures, in `router/core.ts`; the C# side by
`IsServiceKnown` in `RouterCore.cs`, over `_services` and `TakesProcedure`; the Rust side by
`is_service_known` in `router/core.rs`, over `resolvers` and `takes_procedure`; each with the
details `no service <id>` and `no procedure <id> in service <id>`, and each looks a request's series
up before step 3. A transport is asked per connection whether it carries both ways, whether it
carries a credential and whether it is secure: an optional member on the TypeScript side
(`isTwoWay?`, `carriesCredential?`, `isSecure?`), a default member on the C# and Rust sides. The
join forwards those to the transport that drew a handle, and refuses two transports of one type. A
broker's server transport knows the name each OPEN reached. Two C# outputs of one `.proto` cannot
share a process: `namespace` is refused for a `.proto` source (`builder/src/config.ts`), so both
write one namespace (CS0101, CS0433).

**The standards.**

- **RFC 9110 [§15.5.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.4) and
  [§15.5.5](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.5)**: an origin server that hides a
  forbidden resource MAY answer 404, "not willing to disclose that one exists". Hence step 5's
  codes, never `ACCESS_DENIED`.
- **gRPC's status codes**: `UNIMPLEMENTED` (12), "not implemented or not supported/enabled in this
  service", the analogue of 18 and 19; `PERMISSION_DENIED` (7) is the caller's, which a
  transport's list is not.
- **Envoy's RBAC filter** (`extensions.filters.http.rbac.v3.RBAC`, `rules`): "If absent, no RBAC
  enforcement occurs. If set but empty, all requests are denied." Absent and empty held apart; a
  policy per listener, as ASP.NET Core's `RequireHost("*:5001")` restricts an endpoint per port.
- **Transcoding 3.2 and spec 16.6**: the default route is the service's name, `/`, the procedure's
  name, as the definitions write them, and 16.6 folds case: the selector's form, not gRPC's `:path`
  nor buf's `types`, which are fully qualified.
- **buf.gen.yaml v2**, `inputs[].types` and `exclude_types`: a cut of one contract in the
  generation's configuration, not a second contract.
- **`descriptor.proto`'s `MethodOptions.IdempotencyLevel`**: `NO_SIDE_EFFECTS`, `IDEMPOTENT`,
  `IDEMPOTENCY_UNKNOWN`, which a selection names.
- **OpenTelemetry's `rpc.method`**: `_OTHER` for a method the server does not recognize; a
  procedure its transport does not take is one its side declared, so it keeps its series.
- **YAML 1.2.2 §3.2.1.1**: a mapping's keys are unique, so `server.transports` is a mapping, as
  Compose's `services`.
- **gRPC-Go's `SupportPackageIsVersion`**, which 0018 follows: a file names the support it needs.

## Decision

A transport that takes a list of procedures always passes service 0 to the router. The router declares `authenticate` when given an access-token verifier.

**A server's transport takes the procedures it is given** (spec 9.11). Every server transport takes
`procedures`, a list of addresses, a service id and a procedure id each: absent, it takes every
procedure; empty, none. A broker's server transport also takes `proceduresByName`, a name it serves
to its list, in place of `procedures` for a connection its OPEN reached by that name. Both are
checked as the transport is built (9.12): an id outside 16.2's ranges, service 0, and a name the
broker's transport does not serve are refused; an address named twice is one.

**Its router answers any other at step 5, as one to no resolver.** Past step 4, for a request that
names no destination on a connection whose transport names procedures, a resolver whose address the
transport does not take is none, and its service is known there only when some resolver of it is
registered whose address the transport takes: `SERVICE_UNKNOWN` otherwise, `PROCEDURE_UNKNOWN` for
a procedure of a service known there. The details are step 5's, `no service 9` and `no procedure 99
in service 1`, which the spec states and the conversations compare, so nothing of the answer
tells a procedure left out from one absent, nor a service whose every procedure is left out from one
absent. The request takes its place among the calls its connection answers (step 3), and nothing of
it is read past its header: its credential, its admission, its transfer's credit, its payload and
its subscription are never reached. A request that names a destination is its relay's, whatever its
connection's transport takes. What a transport takes grants no access, withdraws no session, and
each procedure it takes keeps its own admission.

**It is asked only when named.** The predicate `takesProcedure(connectionHandle, address)` is the
transport's that holds a list. On the TypeScript side it is an optional member, defined only on a
transport given a list, or a join with such a member, and the router's port carries it only then,
as it models `isTwoWay?`. On the C# and Rust sides a default member, `NamesProcedures` and
`names_procedures`, answers `false`, `true` on a transport given a list and a join's the OR of its
members', asked once as the router is built, which then asks `TakesProcedure` per request or never.
The join forwards `takesProcedure` to the transport that drew the handle, `false` for a handle it
does not hold (15.14).

**It counts under its procedure.** A call its connection's transport does not take is its
procedure's where its router declares it, as a call past step 3 is, and ends `failure` with the
code it was answered (debugging 8.3): its series tells it from an absent procedure's, which no peer
can. A procedure's server series therefore take `SERVICE_UNKNOWN` and `PROCEDURE_UNKNOWN` among
their codes, 15 of them, 41 series a procedure (7.6, 7.7).

**One `.proto` gives several packages.** An output of `beadc.yaml` holds three keys, each holding a
selection of procedures:

```yaml
outputs:
  - language: typescript
    out: gen/server
    server:
      transports:
        webSocket: {}
        admin: { procedures: { include: [Shop/*] } }
        orders: { procedures: { include: [Shop/placeOrder, Shop/cancelOrder] } }
    gateway:
      procedures: { kind: [request], idempotencyLevel: [NO_SIDE_EFFECTS] }
  - language: csharp
    out: gen/only-sign-up
    client:
      procedures: { include: [Auth/signUp] }
```

- **`server`**, of `procedures` and `transports`: the server class, its resolvers, its commands'
  requesters and its notifiers, holds what `procedures` selects, every procedure where it is absent.
  `server.transports` maps each key, a lower-camel identifier, to the procedures one transport, or
  one name of a broker's, takes, cut from the `request` and `notifies` procedures the server holds;
  a key names no transport type. Its entry reads `{ procedures, kind }`: `kind`, `websocket`,
  `http`, `mqtt` or `amqp`, is optional, names the transport the wiring makes for the key, and is
  required on an output with `wiring` (`WIRING_KIND_MISSING`)
  ([0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)).
- **`client`**, of `procedures` and `transports`: the client class, its requesters, its
  notifications and the resolvers of the commands it answers, holds what `procedures` selects.
  `client.transports` maps each key to `{ kind }` alone: a client transport the wiring makes, which
  carries every procedure the client class holds.
- **`wiring: {}`**, on any output of a file: beadc writes that output's wiring,
  its transports made, joined and started, its resolvers registered and its clients connected
  (0058). Under it, two server keys of `websocket`, or two of `http`, are refused
  (`WIRING_KIND_TWICE`), since one join takes one transport of a type (spec 15.14).
- **`gateway`**, of `procedures` and, on a TypeScript output, `runtime`: the route table, the
  document and the `<Name>HttpClient` of the `request` and `notifies` procedures it selects,
  `gateway: {}` every one, and `runtime` the route table's runtime. The document describes the
  messages and the enums its routes reach, and no other (transcoding 11.7). An output's `http` and
  `httpRuntime` are refused, naming `gateway: {}` and `gateway.runtime`.
- An output that names neither `server` nor `client` writes both whole; one that names one writes
  that one alone, so an output that keeps both and gives its server transports writes `client: {}`
  beside `server`. `gateway` is independent of both.
- **A selection** holds `include` and `exclude`, of `Service/procedure` or `Service/*`, `kind` and
  `idempotencyLevel`; a procedure is selected when `include` names it or is absent, its kind and
  its level are listed or their key is absent, and no `exclude` names it. A list of selections holds
  what any selects; `[]` holds none.

`<Svc>Procedures` holds the union of what the three select, and a service none selects is not
written. Each class is printed over its own pick of it (0018).

**An output's messages follow the procedures it names.** Where each side an output writes names its
`procedures`, `messages: generate` writes the protobuf declarations their union reaches. How much
of the contract the selections cover does not count, so a service added to it takes no message out of
an output. A side that names none takes every procedure, and the output then keeps the whole message files, as
one that names neither `server` nor `client` does. The inputs, results and notifications are roots
of that graph, and so is a service's failure catalogue. Admission hooks and gateways read the same
bindings. Failure details are text (spec 7.6). Buf's
[`types` filter](https://buf.build/docs/generate/usage/#by-type) follows fields, extensions and
custom options, and remaps the source locations each generator reads for its comments. It empties a
message that only encloses a reached one, and an emptied message reads a payload's fields as
unknown, so the builder makes each a root of its own and filters again. The well-known types and the
builder's own imports keep their canonical descriptors where used. Procedures that reach
`google.protobuf.Any` keep the whole message files, on every side: the payload's `@type` names the
message only at run time (transcoding 5.4, item 6). The files the filter reached join them, an
extension in a file nothing imports among them, so a procedure that reaches an `Any` takes no message out of
an output it joins. A message file the procedures no longer reach is taken out under `clean`, and
stays without it, unnamed ([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)). With
`messages: external`, the application supplies the messages to the generated service code.

Where `server.transports` is given,
the output writes `bead_served.ts`, `SERVED_PROCEDURES`, `BeadServed.cs`, `ServedProcedures`, and
`bead_served.rs`, `SERVED_PROCEDURES`, one member per key in the order written, the key in Pascal
case on the C# side and in snake case on the Rust side: the lists the application hands each
transport as its `procedures`. That file alone names the contract 8,
`GENERATED_CODE_SUPPORTS_VERSION_8`, `GeneratedCode.SupportsVersion8` and
`bead::GENERATED_CODE_SUPPORTS_VERSION_8`, so a runtime that lacks
the option fails on the counter, not on a signature or, in TypeScript, not at all.

**Its rules.** As `beadc.yaml` is read, each key of the three a mapping of its own keys, a
selection's keys, kinds and levels, a selector's form and `gateway.runtime` on a C# output are held,
each refusal naming its key. Against the blueprint, three rules of `generate`, each an error:
`SELECTOR_UNMATCHED`, an `include` or `exclude` that names no service or procedure, or one its
entry cannot hold, naming the Bead form where one is near (`hello.v1.HelloService/SayHello`:
`Hello/sayHello`?); `SELECTION_EMPTY`, a `procedures` of selections that select none; and
`GATEWAY_EMPTY`, a `gateway` that selects no `request` and no `notifies`.

Nothing new goes on the wire.

## Consequences

- **Two transports of one type are two routers.** The join refuses two transports of one type
  (0062), so a server whose two WebSocket listeners take different procedures runs two servers,
  each with its router and its sessions.
- **A resolver of a procedure the server class does not serve** is a type error on the TypeScript
  side, no method on the Rust side (E0599), and an `ArgumentException` as `On` is called on the C#
  side, the descriptors of one service
  sharing one type tag: a platform row of `docs/support.md`.
- **The series a procedure takes grow by two**, `failure` under `SERVICE_UNKNOWN` and
  `PROCEDURE_UNKNOWN`: 64 in the server families, 4,100 for 100 procedures (0013).
- **The Rust target writes the addresses** as the other two do, `SERVED_PROCEDURES` in
  `bead_served.rs`, a `const` whose field a key is a list of exhaustive `ProcedureAddress`es,
  naming 8 ([0051](0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md)).
- **`http: true` and `httpRuntime` are refused**, naming `gateway: {}` and `gateway.runtime`: a
  break a minor makes while the major is 0
  ([0008](0008-three-version-axes-and-names-qualified-by-their-owner.md)), and a `beadc.yaml` that
  names either generates nothing until its author writes `gateway` in its place.

**Its gates**: the eleven conversations of 9.11 and the exit that counts one, played by every side;
the twins of 9.12 and of the predicate, named on every side; the builder's tests of the keys, the
picks and the three rules, and of `kind` and `wiring`'s rules (0058); `generate --check` over every
output.

## Ahead

- A whole message output that includes extensions declared in files nothing imports.
- A selection that reaches `Any` through the fields of the procedures it reaches.

## The Tenth Man

The decision met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at
xhigh effort: ten objections, each checked against its probe or the code before it was answered.
Nine were accepted, one in part, and none refused. A transport's `kind`, `client.transports` and
`wiring` met it in
[0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)'s
round, which that record keeps.

| Objection                                                                                                                                                                                                                                                                                          | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. `SELECTION_SPLIT` refuses the draft's own worker and the package planner's (a page outside the repository that drafts an output's `beadc.yaml` from a blueprint), and its fix, an output each, does not compile in one C# process; each class can be printed over its own pick of one constant | **Accepted.** Verified: `config.ts` refuses `namespace` for a `.proto` source, so two C# outputs write `namespace Hello.V1;` twice (CS0101, CS0433); a probe of it type-checks. `<Svc>Procedures` holds the union; the server class and its types are printed over the served pick, the client class and its types over the called pick; TypeScript's picks unexported frozen objects, C#'s internal `Served` and `Called` lists. The gateway's split rule goes too: one `gateway` selection, one table. On the C# side a resolver of a procedure the server does not serve is refused at run time (`ServiceServer.cs:463`), a platform row of `docs/support.md` |
| T2. A door is a listener, not a transport type: the draft refuses two entries of one type, then recommends them; the join's one-per-type costs two routers; the transport type is deployment by the draft's own test                                                                               | **In part.** Accepted: two doors of one type are allowed, the read-time one-per-type and `gateway`/`memory` checks go, and this record's consequences and the matrix's row say two transports of one type are two routers. Changed: a door is a key of the mapping `server.transports`, not a `name` member, since a broker's `names` are its topics (0040, 0041) and `name` beside `transport: mqtt` would read as one (0003); and the door holds no `transport`, which binds nothing. The per-name set of a broker transport is `proceduresByName`, with no handle change: the transport knows the name each OPEN reached (`broker-transport-server.ts`)       |
| T3. `gateway` is no transport, the draft spells the gateway three ways, and question 7 is 0003's, not taste                                                                                                                                                                                        | **Accepted.** `gateway` is an output's own key, in place of `http: true`, and `gateway.runtime` in place of `httpRuntime`; `http` and `httpRuntime` refused naming their successor; every `beadc.yaml`, `tools/check-transcoding.mjs`, the goldens and transcoding 12.1 move in one commit; the CHANGELOG says so under Removed. `GATEWAY_EMPTY` stays, on the new key                                                                                                                                                                                                                                                                                           |
| T4. `serves` and `calls` misname what they select when a procedure is a command, and one entry does two jobs, so a door's filter removes the server's commands                                                                                                                                     | **Accepted.** Verified: `HelloServer.Command` holds the command's requester, `HelloClient.On` its resolver (`HelloBead.cs`). The keys are `server` and `client`, each its own selection; the server's transports are a mapping inside it, each cut from what the server holds, its requests and notifications alone (16.11); an `include` naming a procedure the server does not hold is `SELECTOR_UNMATCHED`                                                                                                                                                                                                                                                    |
| T5. An unregistered procedure of a registered service, on a transport that takes none of that service, leaks the service, and no conversation plays it                                                                                                                                             | **Accepted.** Verified on the three sides, at step 5 (`router/core.ts`, `RouterCore.cs`, `router/core.rs`). 9.11 states it: a service is known on a connection when a resolver of it is registered whose address its transport takes; each side scans its registry's procedures of that service on that path alone. The `stranger` conversation sends procedure 99 of service 1, answered `SERVICE_UNKNOWN`, `no service 1`. The optional metrics step is not added: the exit already plays `_OTHER` under a list                                                                                                                                                |
| T6. 9.12 refuses an empty list, against Envoy's RBAC, which the draft cites, and a door taking none is unsayable                                                                                                                                                                                   | **Accepted.** Envoy's text verified: "If absent, no RBAC enforcement occurs. If set but empty, all requests are denied." Absent takes every procedure, empty none; 9.12 refuses only an id out of range, service 0, and a broker's name it does not serve. Since an empty list is seen by a peer, it is one of the eleven conversations of 9.11, T5's step among them, and a twin; the schema's `procedures` takes `[]`. `SELECTION_EMPTY` stays for a selection that selects none; `procedures: []` written is no slip                                                                                                                                          |
| T7. The counter has to move: failing where the application hands the list over is the failure on a signature 0018 chose the counter to avoid, and TypeScript may fail open                                                                                                                         | **Accepted.** Verified: 0018, "fails on the counter (TS2724, CS0117), not on a signature"; `ITransportServerOptions` held `clock` alone and no factory refused an extra member. `bead_served.ts` names `GENERATED_CODE_SUPPORTS_VERSION_8` of `./service`, `BeadServed.cs` `GeneratedCode.SupportsVersion8`; every other file keeps 7; `tools/names.tsv` holds the constant's row. The alternative, transports refusing unknown members, is refused: structural typing ignores extras, and the counter answers                                                                                                                                                   |
| T8. The selector's form is grounded on standards it departs from, and a selector copied from the `.proto` finds nothing                                                                                                                                                                            | **Accepted.** The form is grounded on transcoding 3.2's default route and 16.6. `SELECTOR_UNMATCHED` recognises a service's `proto.fullName`, which the blueprint holds where a front end read it (`model/blueprint.ts:121`), and folds the procedure by 16.6 (`SayHello`, `sayHello`), the blueprint keeping no rpc name of its own; the README says the form is not buf's `types`                                                                                                                                                                                                                                                                              |
| T9. A server whose transports name no procedures still pays for the ask on every request, a regular expression per request through a TypeScript join                                                                                                                                               | **Accepted.** TypeScript: `takesProcedure` is absent on a transport given no list, a join defines it only when a member does, and the router's port carries it only then. C# and Rust: a default member `NamesProcedures`/`names_procedures`, `false`, a join's the OR of its members', asked once as the router is built. Twin: "a router whose transport names no procedures never asks". The benches read it once in CI                                                                                                                                                                                                                                       |
| T10. The package planner's derived folder `gen/<language>-<n>` over-applies the user's rule: `out` is no selector, and numbers renumber                                                                                                                                                            | **Accepted.** The planner derives the folder from the package's content, de-duplicated, and each transport's key likewise. The user's rule holds as the planner keeps it: the folder and each transport's key are derived from the package's content and shown, never typed into the planner, and renamed in `beadc.yaml`                                                                                                                                                                                                                                                                                                                                        |

Refused besides, each weighed: a door keyed by `name`, or by its transport's type, or by the
participant's id, which is the admission's; a broker's names in `beadc.yaml`, which are deployment;
two broker transports over one participant for two sets; `ACCESS_DENIED`, a new code or a debug
event, where the answer hides and the series tells; a list that refuses empty; the counter unmoved;
one `NamesProcedures` member on the TypeScript side too, whose port models "not asked" as an absent
member already; an interop case, since a peer reads codes 18 and 19 both ways already; a package
name per output, publication on a registry being undecided; and a C# compile-time refusal of a resolver its server
does not serve, which would need a type tag per side.

### The messages of a selection

| Objection                                                                                                                                                             | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. The filter's capture plugin does not say it reads editions, so a narrowed output refuses every contract written in one, `spec/validations.proto` among them       | **Accepted.** The plugin answers what protoc-gen-es answers: proto3's optional fields, editions, and protobuf-es's own `minimumEdition` and `maximumEdition`. The bound of 2024 the remedy wrote refuses edition 2026, which beadc and its three generators take. Outputs in the editions 2023, 2024 and 2026 compile in the three languages                                                                                                                                  |
| T2. A message that only encloses a reached one is written without its fields, under its own name, and reads a payload as empty                                        | **Accepted.** Each message Buf emptied, of its fields, its extension ranges or its reserved numbers and names, becomes a root, and the filter runs again until none is left. A contract without the case runs Buf once, and the goldens do not move                                                                                                                                                                                                                           |
| T3. The upgrade leaves message files that no longer compile, `generate --check` passes, and `clean: true` misses a TypeScript one whose `.proto` opens with a licence | **Accepted.** protoc-gen-es's header is found under the comments it writes above it. Without `clean`, a leftover message file is named, and fails `--check`, only when it is one of the contract's own `.proto`, at the path beadc gives it, in an output whose messages follow its procedures. beadc wrote that path itself, so 0022's reason, that a file under these headers may be a project's own, does not cover it. A message file of any other `.proto` stays unnamed |
| T4. An unchanged output loses types when a service it does not select joins the contract, an addition `beadc breaking` takes                                          | **Accepted.** The rule reads the sides an output writes: each names its `procedures`, and the messages follow them, whatever they cover; one names none, and the files stay whole. Buf's `types` works so: absent, it filters nothing. A selection that covers the whole contract is filtered too, where the proposal kept its files byte for byte                                                                                                                            |
| T5. A server and a client lose the types an `Any` names at run time, as a gateway would                                                                               | **Accepted.** Procedures that reach `google.protobuf.Any` keep the whole message files on every side. The answer is read from the filter's own result, so an `Any` in an extension, or in a message that encloses a bound one, counts too                                                                                                                                                                                                                                     |
| T6. A narrowed output writes an extension declared in a file nothing imports, which the whole output does not                                                         | **Accepted.** The README states both. That a whole output misses such an extension predates the change, and is work ahead                                                                                                                                                                                                                                                                                                                                                     |
| T7. An output of `procedures: []` alone writes no file and says nothing                                                                                               | **Accepted.** The README and the CHANGELOG say it. `[]` is how an output says none, so nothing is refused                                                                                                                                                                                                                                                                                                                                                                     |
| T8. A narrowed gateway's OpenAPI document still describes messages of procedures it leaves out                                                                        | **Accepted.** `componentSchemasOf` writes a schema for every message of the blueprint. A document's schemas are those its routes reach, by the table on a document's schemas below                                                                                                                                                                                                                                                                                            |

Judged: `builder/src/message-selection.ts`, `builder/src/generate.ts` and their callers, their tests and goldens, `builder/README.md`, this record, 0022 and `CHANGELOG.md`; the dissent: Opus 5.6 (`claude-opus-5-6`), effort xhigh.

### The messages of a selection, a second round

| Objection                                                                                                                                                                     | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1. `generate --check` fails on a project's own message file, for a `.proto` of the roots that no procedure reaches and beadc never wrote, and tells the project to delete it | **Accepted**; revises round 1's answer to T3, which took each `.proto` of the contract for beadc's. A leftover message file is named only where some output of the contract can hold it: among the whole message files, or among those all its procedures reach. The remedy also counted any file that extends a message of a reached file, which still named a project's own, so the filter answers instead. beadc's own files are left out. One limit stays: a file beadc wrote is not named once a change to the contract leaves it out of every procedure's reach. Its header is the one a project's own file carries, and `clean` takes it out |
| U2. A procedure that reaches an `Any` joins the selection, `beadc breaking` takes it, and the output loses the extensions declared in a file nothing imports                  | **Accepted**; revises round 1's answers to T4 and T5. Where an `Any` is reached, the output holds the whole message files and those the filter reached. A selection that grows takes no file out. An output with a side that names no `procedures` still misses such an extension, the work ahead of T6                                                                                                                                                                                                                                                                                                                                             |
| U3. Where a system folds case, a `.proto` or a folder renamed by its case alone has its files deleted as they are written, under `clean`                                      | **Accepted.** A leftover path that is on disk a file the run writes, by its real path, is not left over, whichever output writes it. Where case counts, the two are distinct files and the old one goes. Two outputs in `gen` and `Gen`, the first of `procedures: []`, keep the second's files                                                                                                                                                                                                                                                                                                                                                     |
| U4. An `Any` that only a custom option's message declares keeps the whole message files, though no payload holds it                                                           | **Accepted.** The README says it. The whole files are the safe answer. Reading the `Any` from the fields of what the procedures reach is work ahead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| U5. A licence whose lines read as another generator's header gives a leftover `_pb.ts` another source                                                                         | **Accepted**; revises round 1's answer to T3. protoc-gen-es's source is read on the line under its own header, before the other generators' patterns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| U6. In Rust, a message file at any depth under `messages/` counts as at the path beadc gives it                                                                               | **Accepted.** A Rust file counts only directly in `messages/`, where beadc writes them all                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Judged: `namesProcedures` in `builder/src/model/selection.ts`, `builder/src/generate.ts`, `builder/src/message-selection.ts`, their tests, `builder/README.md`, this record and 0022; the dissent: Opus 5.6 (`claude-opus-5-6`), effort xhigh.

### The messages of a selection, a third round

| Objection                                                                                                                                                                                                         | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1. Without `clean`, `generate --check` still names a project's own message file, one of a `.proto` that only procedures the output leaves out reach. Taking the file out, as it asks, breaks the project's build | **Accepted in part**; revises round 1's answer to T3 and round 2's answers to U1 and U6. No leftover message file is named without `clean`, as 0022 has it: no question put to the contract tells who ran the generator. The claim that a leftover file which imports a type no longer written always fails the build is refused. A C# build passes where only an rpc of its `.proto` uses that type, and `ToString` of its messages then throws `TypeInitializationException`. The README and the CHANGELOG say so. A leftover file that compiles is not written again. T3's half on `clean` stands |
| V2. In beadc's image, over a folder mounted from Windows, a file renamed by its case alone is still deleted as it is written                                                                                      | **Accepted**; revises round 2's answer to U3. There, one file has two real paths, each in the case it is asked. Two paths equal once their case is folded are one file when their file numbers are equal                                                                                                                                                                                                                                                                                                                                                                                             |
| V3. Two outputs whose folders are one on disk still lose files where one is a link to the other. In `gen` and `Gen`, one leftover file ends the run with `ENOENT`                                                 | **Accepted**; revises round 2's answer to U3. The real path is what is folded, so a link is followed, and a file listed twice is taken out once. `beadc.yaml` is not refused for such a link, which works once no file is lost                                                                                                                                                                                                                                                                                                                                                                       |

Judged: `builder/src/generate.ts`, `builder/src/message-selection.ts`, their tests, `builder/README.md`, this record, 0022 and `CHANGELOG.md`; the dissent: Opus 5.6 (`claude-opus-5-6`), effort xhigh.

### A document's schemas

| Objection                                                                                                                                                                                                                                                                                                                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1. Where an operation reaches a `google.protobuf.Any`, the document keeps every schema of the blueprint, since the `Any`'s description says its `@type` names a message of the document's. That sentence is false: the blueprint holds what the bindings reach, never a message that is only packed, and a gateway takes many more | **Accepted.** There is no exception. The description says that the `@type` names a message the gateway's definitions hold, which the document may not describe, as transcoding 5.4, item 6, has it. A gateway of one procedure that reaches an `Any` describes that procedure's messages alone. T5 stands: whole message files hold what an `Any` packs, and a document never did. gnostic's protoc-gen-openapi and protoc-gen-openapiv2 add no message for an `Any` either |
| D2. One pass over the document cannot tell that an operation reaches an `Any`: it is written inline, and a field's comment replaces its description                                                                                                                                                                                 | **Accepted.** The question goes with the exception. The pass reads each `$ref` and nothing else                                                                                                                                                                                                                                                                                                                                                                             |
| D3. A commented field loses the words 11.9 requires of its form, the range of a 64-bit integer among them                                                                                                                                                                                                                           | **Accepted.** The form's words follow the field's own. The defect predates the change and is mended with it, since the new words on an `Any` would otherwise be missing from every commented one                                                                                                                                                                                                                                                                            |
| D4. `openapi.out` is not byte for byte the document of a gateway that selects every procedure, as 0022 says, where a service holds commands alone                                                                                                                                                                                   | **Accepted.** `info` and `tags` name the services that have a route, so 0022's sentence holds as written. A contract of no route keeps its services there, since OpenAPI requires a title and a version. No gateway has such a document (`GATEWAY_EMPTY`)                                                                                                                                                                                                                   |
| D5. The peers do not agree that `openapi.out` leaves out a message no route reaches, and a project that generates types from it loses some                                                                                                                                                                                          | **Accepted.** gnostic's writes what an operation refers to; protoc-gen-openapiv2 goes through every method, one without a rule among them; protoc-gen-connect-openapi has an option, `trim-unused-types`. OpenAPI 3.1.1 settles it: what its [Components Object](https://spec.openapis.org/oas/v3.1.1.html#components-object) defines has "no effect on the API" unless something outside it refers to it. The CHANGELOG marks the loss **Breaking**                        |
| D6. `openapi.out` never held a message no rpc uses, so it loses none                                                                                                                                                                                                                                                                | **Accepted.** No text announces it. What goes is a command's messages, a left-out procedure's, and a `ValidationProblem` nothing names                                                                                                                                                                                                                                                                                                                                      |
| D7. The repository's own documents barely show the rule, and no test tells the exception from its absence                                                                                                                                                                                                                           | **Accepted in part.** A test holds a contract of every place a schema is named from, with a command, a procedure left out and an `Any`, each gateway's schemas by name. An enum that a query or a path alone names is refused: each procedure a client calls has a default `POST` (transcoding 3.2), whose body names the whole request                                                                                                                                     |
| D8. `Problem` and `ValidationProblem` are kept whatever the operations reach, though `Problem` needs no exception and the other is an orphan where no request holds rules                                                                                                                                                           | **Accepted.** The rule covers every schema of the document, those two among them                                                                                                                                                                                                                                                                                                                                                                                            |
| D9. The list of what moves leaves out `HTTP_ANY`'s message and row, the unit of section 11 and the transcoding's version, 0022, and `examples/hello`, regenerated on two branches                                                                                                                                                   | **Accepted in part.** `HTTP_ANY` names the gateway's definitions, the units are acknowledged, and the second of the two branches to merge generates the example again. The version does not move: 0.14.0 is already one step past the last release's 0.13.0, and `tools/check-versions.mjs` takes one step a release. 0022 needs no change, by D4                                                                                                                           |

Judged: `componentSchemasOf` and `fieldSchemaOf` in `builder/src/openapi/schemas.ts`, `documentValueOf` in `builder/src/openapi/document.ts`, `documentTextOf` in `builder/src/generate.ts`, `builder/src/front-end/http.ts`, their tests and goldens, `spec/transcoding.md` 11, `builder/README.md`, this record, 0022 and `CHANGELOG.md`; the dissent: Opus 5.6 (`claude-opus-5-6`), effort xhigh.
