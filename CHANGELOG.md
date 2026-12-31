# Changelog

All notable changes to this repository are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- On the TypeScript side, two client sides generated from two versions of one contract, at one revision, each
  write and read by their own codec over one client, as on the C# and Rust sides. The second's request was
  written, and its answer and notifications read, by the first's codec, so a field its version adds was lost
  with no error. The first to register still asks for both, and what the other gives goes nowhere. A
  notification that one side's codec refuses now reaches the other, its failure reported once a codec. The
  first callback of a second side, registered while a notification is read, hears the next one, where it
  heard that one.
- **Breaking:** on the TypeScript side, `getNotification` gives the same notification for the same serializer,
  `validate`, `failFast` and `unsubscribe`, and another for any other. It gave one a procedure, whatever you
  asked with. The options of the client side that subscribes now decide whether its request is judged, where
  those of the side built first did. A side that joins a subscription sends no request, so nothing is judged.
  Move a serializer, a `validate` or an `unsubscribe` you write in place out of what asks. Otherwise each
  ask gives another notification: code that asks again, and subscribes again when what it is given changes,
  does so each time, and can miss what is sent meanwhile. Each serializer written in place also reads every
  notification for itself. Where your own codec asks first, a codec of Bead's for one payload and then one
  for another no longer both get a notification. The second is refused with a `ProgrammerError`,
  `already a notification of other payloads`.
- **Breaking:** on the C# and Rust sides, as on the TypeScript side, each client side of a shared client goes by its
  own rules. The options of the one that subscribes, `Validates` and `FailFast` or `validates` and `fail_fast`, decide
  whether its request is judged, and the unsubscription it was asked for with leaves its subscription. Those of the
  side built first did, and the later ones went nowhere, with no error. On the C# side, `GetNotification` gives another
  object for other rules or another `Unsubscribe`, where it gave one for each set of types. Keep an `Unsubscribe`
  outside of what asks if your code compares what it is given.
- **Breaking:** on the C# and Rust sides, as on the TypeScript side, a codec or a serializer that you write yourself
  works for the ask that gave it. When one client asked twice for a notification with the same types, the first
  codec wrote and read for both, and the second never ran, with no error. The codec of the ask that subscribes now
  writes the request, and each ask reads the notifications by its own. A server can notify in the form it was asked
  in, so an ask that joins gets the other's form until the subscription ends, also once the ask that opened it has
  left. What its codec refuses, its callback does not get, and the router reports a `PAYLOAD_UNDECODABLE` on `Error`
  or `on_error`. What its codec misreads, degrees of another unit, say, its callback gets as a wrong value, with no
  error. Both callbacks got the first codec's value before. Have each codec refuse the other's form or read both, or
  give each a client. On the C# side, `GetNotification` gives another object for another serializer, and each one
  that a callback listens by reads every notification: keep yours outside of what asks, and make it a class, since a
  struct is another object each time you give it. On the Rust side, a clone is another codec, and each client side of a
  descriptor that you write has a clone. To have one read for every ask, hold each of yours, the codecs of the request
  and of its answer too, in an `Arc`, now a `PayloadCodec`, and clone that. The Rust side also takes two types of
  codec for one type of value, one of them yours, where it refused the second. The codecs that beadc writes, and
  Bead's own, work as before.
- A C# project from `beadc init` downloads Bead's packages into `bead-release/` when you restore or build
  it, and its `.gitignore` leaves that folder out, where 0.22.0 had you download and commit them. Commit
  `packages.lock.json`, which holds the SHA-512 of each package. The first build of a clone now reaches
  github.com. An older project builds as before. When you add a choice to it, `beadc init` shows the edits
  for its `.csproj`.
- The `Program.cs` from `beadc init` writes each option as `new()`, where it wrote the type's full name.

### Fixed

- The TypeScript MQTT 5 adapter checks SUBACK and UNSUBACK properties before accepting their
  reason codes. A malformed acknowledgement fails its pending request with the link's loss,
  even while the application holds a message unsettled.
- On the Rust side, an `unsubscribe` that panics fails the leave with what it said, and the next registration asks
  anew. The leave said that the router was disposed, and every later registration of that notification waited for ever.
- On the TypeScript and C# sides, where two callbacks of a notification register around the leave of the last
  one, the request that goes is that of the first to register. It could be the other's, sent as soon as the
  leave had ended, and the first then heard what the other had asked for.
- On the three sides, a callback registered again as its notification is told `dropped` hears it, also when a
  registration was still under way. It was told that it had registered, no request went, and it heard nothing.
  A registration that a drop finds waiting for the last callback to leave no longer subscribes either: it
  failed, and its subscription stayed at the server with nobody to hear it. On the TypeScript side, a callback
  that the `unsubscribe` of its notification registers before it waits for anything hears it as well. That
  registration now waits for the leave, as on the C# and Rust sides, so an `unsubscribe` that awaits it never
  settles, and neither does any registration made after. That wait is outside of a registration's timeout and
  its signal, and a new connection does not end it.
- On the three sides, a callback registered while the last one leaves hears nothing of the subscription left. It
  heard what came until the leave ended, which another callback had asked for, before it was told that it was
  registered. A program that leaves and registers again for the same thing no longer hears what comes meanwhile.
- On the C# side, a notification that came before its server ended the subscription, or before the connection
  went, is heard by the callbacks it came for, also when they are still busy. It was lost, reported as one that
  `should not have been triggered`, or heard by a callback registered since, for what another had asked for.
  So a callback can be called after `Dropped` is told, or after its own registration has failed, with what came
  before the end. One registered as another notification is told dropped can still hear what waited for the
  subscription before its own, and its registration then fails. So can one registered after your own call of
  `UnregisterNotification`.
- On the C# and Rust sides, a notification that comes as the last callback leaves is dropped in silence. The router
  could report it on its `Error` or `on_error` as one that `should not have been triggered`, a programmer's error
  that the program had not made.
- On the C# and Rust sides, a registration whose connection goes as it is about to ask fails as disconnected, with
  a `DisconnectException` or a `CallError::Disconnected`. It could fail with a programmer's error, which says that
  its router does not hold the notification. On the Rust side, its request also went on the next connection once
  the notification was dropped, and the server kept a subscription that nobody held. It no longer goes.
- On every side, an HTTP gateway answers a stream 502 when its connection closes as it subscribes. It could answer
  500, and report a programmer's error that the program had not made.
- The Mosquitto configuration from `beadc init` advertises a Receive Maximum of 65,534 and avoids
  a spurious receive-quota warning on QoS 1 traffic.
- C# projects from `beadc init` take their Google.Protobuf version through Bead.Protobuf.
- A C# service from `beadc init` over MQTT or AMQP alone builds. Its `Program.cs` held a function that
  nothing called, which the project's build refuses.
- Whole beadc outputs include protobuf extensions of their messages when the extension is declared
  in a file nothing imports.
- C# and Rust send MQTT 5 PUBACKs in PUBLISH receive order. When you stop with one message still
  unsettled, the PUBACKs of those settled behind it go before the DISCONNECT.
- MQTT 5 reports a link lost during stop before failing requests awaiting SUBACK or PUBACK, on a
  DISCONNECT of 0x87 too. Where no loss is reported, what is left fails as stopped.
- On the TypeScript and Rust sides, as on the C# side, an MQTT 5 unsubscription under way when you stop its adapter
  can still succeed or be refused by its broker's answer. It failed as stopped once what the stop was handed had
  gone. With no answer it fails at its own connect timeout, or as its link ends. The stop does not wait for it.
- On the TypeScript side, an MQTT 5 unsubscription hears its broker's answer behind a message you have not settled
  yet. It timed out, and a refusal was lost. An answer behind a second such message still goes unheard.
- On the TypeScript side, an MQTT 5 publication at most once that its adapter's stop leaves unwritten fails with
  `the link of <id> stopped` where no loss is reported. It said that the link went down.
- On the C# side, an MQTT 5 stop settles after the subscriptions and unsubscriptions its broker left unanswered. It
  could settle just before them.
- A C# MQTT 5 stop settles in its bounds when it, or a call before it, was made under a
  `SynchronizationContext` that runs nothing.
- beadc refuses two services that give a generated command resolver type one name in a TypeScript, C#
  or Rust output, or a Bead client and an HTTP client one name in a C# gateway output. `NAME_TARGET`
  names both services and the type. Rename one service or change what the output selects.
- A TypeScript project with `types: []`, a page's for example, compiles against the package without
  `@types/node` or `skipLibCheck`. Only `websocket-server` and `websocket-transport-server` still need
  Node's types.
- A second `beadc init` refuses a `--procedure` that names no procedure, including on a side that takes
  every procedure. When C# wiring moves to another namespace, init removes the unchanged wiring files
  at the former path and names any files it leaves because they differ.
- On the TypeScript side, as on the C# side, an AMQP 1.0 unsubscription under way when you stop its adapter still
  succeeds on its broker's answer, also for a name whose subscription was still under way. It failed as stopped
  while the stop still waited for other names. With no answer it fails as the link ends, unless that subscription
  passes its own `connectTimeout` first: the name is let go then.
- On the C# side, an AMQP 1.0 stop settles after the start, the subscriptions, the publications and the
  unsubscriptions it fails. It could settle just before them. Code that blocks its thread as the stop fails its
  unsubscription can hold that stop 100 ms at most.
- On the C# side, code that blocks its thread on an AMQP 1.0 stop, as a call that stop fails settles, no longer holds
  the stop until it gives up, nor does code that blocks the one thread of its synchronization context, such as a
  window's.
- On the C# side, code that blocks its thread on an MQTT 5 stop, as that stop fails a start that waits for its
  password, no longer holds the stop for good.
- On the C# side, the unsubscription of an AMQP 1.0 inbox that its broker never answered fails, also when its link ends
  meanwhile. It could succeed.
- On the C# side, an AMQP 1.0 subscription given up once its receiver was given its credit succeeds and is held, as on
  the TypeScript side. It failed with its receiver left attached, which could take a message nobody heard.
- On the TypeScript and C# sides, an AMQP 1.0 link stays up when its broker refuses one of two unsubscriptions of its
  inbox and grants the other. It could go down as lost.
- On the C# side, an AMQP 1.0 stop whose broker never answers the deletion of its inbox writes nothing behind its CLOSE.
  It could write the END of its management's session there.
- On the TypeScript and C# sides, an AMQP 1.0 stop asked as the link is lost settles after the unsubscriptions that the
  loss fails.
- On the C# side, an AMQP 1.0 subscription waits for the channel another name gives back, also while the inbox is let
  go. It could fail with `amqp:not-allowed`.
- On the C# side, an AMQP 1.0 inbox let go while another deletion of it still ends waits for its turn. It failed at once
  where the names held took every other channel of the connection.
- On the C# side, a message under way as its AMQP 1.0 link is lost reaches each of its listeners before that link's
  `Down`. The loss waits for them, `ConnectTimeout` at most, 30 s by default, and the calls it fails wait with it.
  Past that, the listeners left do not hear the message.
- On the C# side, a server's stop reports once a name that its AMQP 1.0 broker did not let go in time. It could
  report nothing.
- On the TypeScript and C# sides, an AMQP 1.0 stop still sends what it was handed, within its own bound, when an
  unsubscription asked before it passes its `connectTimeout` meanwhile. The link ended there, and the publications
  that waited for credit failed.
- On the TypeScript and C# sides, a subscription to a name fails with the AMQP 1.0 stop that is under way when its
  broker answers it. It could succeed instead and be given credit, so that its broker could hand a stopping link a
  message.
- On the C# side, the unsubscription of an AMQP 1.0 inbox fails within one `ConnectTimeout` when its broker stops
  answering, and with its `TimeoutException` during a stop too. It could take two, and fail as stopped.
- On the TypeScript side, an AMQP 1.0 link writes no END or DETACH of its own behind its CLOSE.

## [0.22.1] - 2026-12-29

### Changed

- The guides use 0.22.1's image, tarball and packages. Their scenario is built and run again against them.

### Fixed

- On the C# side, `Down` tells the loss of an AMQP link that ends because its inbox, let go and asked again, is
  not held. The call failed and the link closed without it. A call the broker did not refuse now fails once that
  loss was told, and in its words where the loss is what failed it.
- On the C# side, an AMQP link that ends closes its connection before its `Down` is told. A listener that took
  its time kept that connection open, and the broker handed it what came to the names the link served. At most
  once, those messages were lost.
- On the C# side, letting an AMQP name go fails when its link ends before the broker answered, once `Down` told
  that loss, as on the TypeScript side. It settled as if the broker had let the name go, or failed ahead of
  `Down` where its own `connectTimeout` passed while that loss was being told.

## [0.22.0] - 2026-12-29

### Added

- `client: { transports: {} }`, beside a wired `server` in `beadc.yaml`, writes the client and its messages and
  leaves the wiring without it, for an application that makes that client itself. In C#, that took a second
  output of `messages: external`, whose types the first no longer writes. `beadc init --client` on such an
  output brings the client into the wiring.
- The wiring beadc writes takes a `report` callback for the server, gateway, clients and broker
  client participants. It receives each report once with its source. To adopt it in a main that
  installs listeners on those parts, pass `report` and remove the listeners. Client log lines use
  labels such as `webSocket client:`.
- `attachReporter` and `reporterOf` on the TypeScript side, `Reporter.Attach` and `Reporter.Of`
  on the C# side, and `attach_reporter` and `reporter_of` on the Rust side collect reports from
  several parts. A generated wiring with `report` requires generated-code contract 14. Update
  the runtime with the generated wiring.
- DevTools: the columns of the Calls and Envelopes lists take the width you drag them to, and keep it.
  A double click on a column's edge, or Enter on it, fits the column to its widest cell. The arrows
  move it too, and a column never goes under its heading's width.
- A client can authenticate a connection using an OAuth 2.0 or OpenID Connect access token on
  the transports its side supports. Set `accessToken` and `verifyAccessToken` on the TypeScript
  side, `AccessToken` and `VerifyAccessToken` on the C# side, or `access_token` and
  `verify_access_token` on the Rust side. Configure the verifier's accepted audiences.
- Calls use the connection's session until it ends. A relay authenticates its own leg, and calls
  through it still present the destination's credential. A call that ends while waiting for
  authentication is never sent. Authentication renewal stops at session expiry (spec 13.13, 13.14).
- Service ID 0 carries the `authenticate` control procedure. A server that accepts access tokens
  answers other procedures on service 0 with `PROCEDURE_UNKNOWN`. Use nonzero service IDs for
  application procedures.
- To register for notifications while authentication is pending, give the registration
  `credential: { scheme: CredentialScheme.NONE }` on the TypeScript side, `Credential = Credential.None`
  on the C# side, or `RegistrationOptions::default().credential(RequestCredential::None)` on the
  Rust side (spec 13.14).
- The metrics count authentications as `0/authenticate` and their sessions as
  `authenticatedSessions`. Closing a connection or disposing of its router counts an
  authentication still under way as `closed`.
- A `.proto` can list admission rules in order with `all_of`. The first refusal supplies the code
  and detail. The blueprint requires `admission-all-of`, and the generated service requires
  generated-code contract 13. Update beadc and the runtime with the generated service.
- An access refusal tells the hook name from the contract. beadc checks repeated admission rules
  with `ADMISSION_UNIQUE` and compares their order with `PROCEDURE_SAME_ADMISSION_ORDER`.
- The TypeScript side exports `routeExpectations` from `./http-gateway`. Call it once on the
  server that mounts the gateway to have the gateway judge `Expect` as on its own listener.
- Set `keepAliveTimeout` on the TypeScript side, `KeepAliveTimeout` on the C# side or
  `keep_alive_timeout` on the Rust side to control how long an HTTP connection stays idle.
  Set it on the HTTP server, gateway listener or HTTP policy. It defaults to the headers
  timeout (spec 15.12).
- On the TypeScript side, give `createServer` session defaults under `options.sessions` or a
  session manager under `layers.sessions`. The generated wiring passes the defaults through.
- On the C# and Rust sides, two client bindings generated from the same revision of a `.proto`
  can share one notification subscription on the same client. Each callback receives its own
  binding's message type. The first registration supplies the subscription request.
- An adapter an application writes for a broker says that its broker refused a subscription or a publication
  with `BrokerDeniedError` on the TypeScript side, `BrokerDeniedException` on the C# side and
  `BrokerError::denied` on the Rust side, or `BrokerError::denied_by` with its cause. A server's start and a
  client's connect then fail by that refusal, though the broker ends the link behind it. Bead's adapters over
  MQTT 5 and AMQP 1.0 give the same error, a `GenericError` and an `IOException` as before.

### Changed

- The spec moves to 0.25.0 (`spec-v0.25.0`), the debugging companion, `spec/debugging.md`, to 0.16.0
  (`debugging-v0.16.0`), and the transcoding companion, `spec/transcoding.md`, to 0.14.0
  (`transcoding-v0.14.0`).
- **Breaking:** a wiring beadc writes takes no member for a service that its gateway alone holds. It took an
  empty one, `stock: {}` in TypeScript, `Stock = new BeadWiringStockService<object> {}` in C# and
  `stock: WiringStockService {}` in Rust. A main that gives it, one of `beadc init --gateway --procedure`
  among them, no longer compiles until you take it out, with its `use` in Rust.
- **Breaking:** on all three sides, give each WebSocket client subprotocol a valid HTTP token
  and remove duplicates ignoring ASCII case (spec 15.2, 15.15).
- **Breaking:** use ports 1–65535 for HTTP and WebSocket client URLs and gateway caller URLs,
  including URLs passed to custom fetches or handlers. Listeners can use 0 for an assigned port.
  In-memory port 0 remains valid (spec 15.15, transcoding 12.2).
- `beadc init` puts a new project's blueprint in `generated/`, beside the code beadc writes, where it was in
  `gen/`. `examples/hello` and the demo keep theirs there too, with their OpenAPI documents. A project
  already written keeps the folder its `beadc.yaml` names, and a later `init` leaves it there.
- `examples/hello` shows an rpc that a program leaves out. Its contract gains `listGreeted`, which
  `beadc.yaml` excludes from each server, client and gateway, so its messages are not generated.
- `beadc init` writes a TypeScript project that takes Bead by its release's address: `npm install`
  is the whole step, in a clone, a CI job or an image as well. The project's `.npmrc` holds
  `allow-remote=root`, which npm 12 asks for. A project written before keeps its `file:` dependency
  until you change it.
- `beadc init` has a C# project commit the packages of `bead-release/`, so a clone builds without
  downloading them again. `BEADC-TODO.md` downloads them by lines that are the same in bash and in
  PowerShell. A project written before takes the line `bead-release/` out of its `.gitignore` first.
- A C# project `beadc init` writes sets `RestorePackagesWithLockFile`: `packages.lock.json` holds
  the SHA-512 of each package, and `BEADC-TODO.md` shows how to compare those hashes with the
  files you checked. Use `dotnet restore --locked-mode` to require the recorded dependency graph.
- A project `beadc init` writes holds from the start the packages a first message needs, in the
  three languages.
- `BEADC-TODO.md` gives the steps that add a procedure, by the files the project's choices give, and
  ends on the commands that run it. The files say that a resolver fails until it is written only
  where one is left to write.
- **Breaking:** update metrics queries and dashboards to use the OpenTelemetry duration names
  `rpc_client_call_duration_seconds` and `rpc_server_call_duration_seconds`. Use
  `rpc_system_name="bead"`, `rpc_method`, `rpc_status_code` and `error_type`. For `bead_*` counters,
  replace `service` and `procedure` with `rpc_method` and `outcome` and `code` with `rpc_status_code`.
  Replace `bead_subscriptions_dropped_total` with `bead_client_subscriptions_dropped_total` for
  receivers or `bead_server_subscriptions_dropped_total` for senders.
- Update DevTools to 0.22 before upgrading the page it inspects. DevTools 0.21 misreads the new
  metrics. Serve Bead's metrics on their own path if your application exports the same RPC
  metric families.
- In a Rust conformance player, replace `bead::internal::router_metrics_of(&registry, side)` with
  `bead::internal::router_metrics_of(&registry)`.
- **Breaking:** encode brackets in `pathname` as `%5B` and `%5D` and a literal percent as `%25`
  (spec 15.40). For a rolling HTTP upgrade, serve the escaped path on a second server, move
  clients to it, then retire the raw path and upgrade. With nginx, use a path without brackets
  or a `proxy_pass` without a URI so nginx forwards the escapes. WebSocket peers can still
  connect. Update proxies and connection listeners that match their request paths.
- **Breaking:** all three sides derive MQTT 5 WebSocket request targets from the URL text in
  RFC 3986 form (spec 15.26). Check the path and query your broker or gateway signs or routes.
  Existing escapes and an empty query marker are sent as given. For HiveMQ CE, use
  `ws://broker/mqtt` without a trailing `?` when its listener matches `/mqtt`.
- **Breaking:** a gateway's caller writes the path of its base URL in RFC 3986's grammar on every
  side (transcoding 12.2): `|`, `[`, `]` and a `%` that opens no escape are percent-encoded, and
  every final slash is kept. On the C# side `%41` is kept, where it was sent as `A`, and a base that
  ends in `//`, which it read as one slash, now calls `//api/…`, which a Bead gateway answers 404:
  drop the second slash. On the Rust side `%2e` is resolved, and a
  character past ASCII is percent-encoded.
- **Breaking:** a subscription can receive a successful reply followed by `SESSION_REQUIRED` if
  its session ends before the reply. Handle that terminal status and register again after
  establishing a session (spec 13.6).
- **Breaking:** the server delivers each connection's session event to all its listeners before
  delivering the next event. Finish a session listener without waiting for the next event or for
  a call it just enqueued.
- **Breaking:** a call uses the session from message arrival. The `requireSession` admission on
  the TypeScript side, `RequireSession` on the C# side and `AdmissionRule::Session` on the Rust side can admit
  a call whose session ends before its turn. Check the server's session store from the admission
  if a resolver needs a live session. Notification filters use the sessions at their turn.
- **Breaking:** on the C# side, a call a session listener makes while handling a message goes
  after that message's sends. Calls made in a listener for a closing connection fail unsent.
  Start those calls outside the listener. Queued events can arrive after `DisposeAsync` settles.
- The first of cancellation, connection close or router disposal determines a call's outcome
  (spec 9.1). A close uses the call signals as they stood when it arrived. A later cancellation
  cannot replace the close as the cause.
- A cancellation already signalled when the router is disposed ends the call at its peer
  (spec 10.1).
- On the Rust side, a server router propagates a panic from transport disposal. The server
  delivers session-end reports received while removing its transport listeners.
- On the C# and Rust sides, a broker server's start stays pending if the link drops before its
  name requests are answered. It requests the names on the next link.
- On all three sides, a name refusal fails the broker server's start even if the link closes with
  the refusal. In MQTT 5, DISCONNECT `0x87` refuses unanswered subscriptions when it can be
  attributed to their SUBSCRIBE packets. Configure the broker to answer SUBSCRIBE before closing
  the link for a later packet (spec 15.27, 15.31).
- A broker link lost before `up` or within one second of it triggers a wait of at least one second
  before reconnecting. A longer fixed delay still applies. Handle attempt 0 in the participant's
  `tap`. This wait does not call a delay function or count toward `maximumAttempts`.
- A participant that starts again after a stop sends each RESET that stop left once the name the
  connection had opened to is held, where a server that starts is asking it, so a client that
  connects again at its RESET finds the name served.
- On the TypeScript side, a name its broker refuses as a participant links again is reported by the
  server transport that has it, no longer by the participant and its other transports.
- The spec asks a deployment's MQTT 5 broker to keep the link as it refuses a subscription or a
  publication (spec 15.31). The matrix gives the setting of each broker measured.
- **Breaking:** a session identifier uses issuer and `sub`, issuer and `sid`, or `id`. On the
  TypeScript and C# sides, leave out `scheme` or `Scheme`. On the Rust side, replace
  `SessionIdentifier::JwtSub`, `JwtSid` and `Elsewhere` with `Sub`, `Sid` and `Id`. Ending by
  issuer and `sub` ends every session of that person. Ending by issuer and `sid` ends the one it
  identifies. The verifier decides which tokens can open another session (spec 13.10).
- **Breaking:** replace `audience: value` with `audiences: [value]` on the TypeScript side and
  `Audience = value` with `Audiences = [value]` on the C# side. On the Rust side, replace
  `credentials.audience = Some(value)` with `credentials.audiences = vec![value]`.
  A token is accepted if it names a configured audience.
- **Breaking:** return `ACCESS_DENIED` when a call presents an unacceptable credential. A
  resolver's `SESSION_REQUIRED` for a call with a credential becomes `ACCESS_DENIED` on the wire.
  Update clients to handle that status.
- **Breaking:** on the Rust side, `sessions.delete(handle).await` returns `Result<bool, CallError>`.
  Use `let deleted = sessions.delete(handle).await?;` in a function with a compatible error type
  or match the result. Use `end_session` with the session identifier to end a token-authenticated
  session.
- `beadc check` warns with `ADMISSION_RULE_LEFT_OUT` when an admission adds a rule and leaves one
  out from the admission it replaces.
- An OpenAPI operation with a hook lists its 403 response. The credential is required when its
  admission includes `session`.
- On the Rust side, dropping an answer at a zero HTTP/2 window frees its bytes and resets the
  stream once the window opens.
- On the Rust side, server stop gives a stalled response two seconds when the minimum send rate
  is zero or the response has no body.
- **Breaking:** with `messages: generate` and explicit `procedures` on every side, beadc writes
  only the message types those procedures reach and their contract extensions. An unconstrained
  side or a reachable Protobuf `Any` keeps the full message files. An output whose only selection
  is `procedures: []` writes no messages. Generate other needed types in a separate output and
  point any `messages: external` users there. Set `clean: true` or remove stale message files
  to avoid build or descriptor errors.
- An octet past ASCII in a request's field is taken, as opaque data, in a field no Bead server reads: a
  page's cookie that holds `Montréal`, or a proxy's field that names a city. It was answered 400, or
  its HTTP/2 stream was reset. In a field a server reads it still is (spec 15.12).
- An HTTP answer that exceeds its deadline also fails the other writes on its connection and
  resets its HTTP/2 streams with `INTERNAL_ERROR` (spec 15.7, 15.12). A session serving one
  connection idles after its first drop. Shared sessions and gateway sessions handle each answer
  deadline separately. This also applies to cleartext HTTP/2 on the TypeScript side.
- **Breaking:** on the TypeScript side, set `keepAliveTimeout` in Bead's HTTP server or gateway
  options. Leave Node's `createServer` timeout at its default. Bead refuses a different
  underlying timeout at startup.
- On the TypeScript and Rust sides, a new request head on a kept HTTP socket gets a full headers
  timeout from its first byte. A peer that sends only blank lines gets no further response.
- **Breaking:** on all three sides, an offer registers the service and its metrics atomically.
  After a refusal, fix the cause, build another service and offer it. On the Rust side, refusal
  spends the service even when it unwinds and drops the refused codec outside the service lock.
  On the TypeScript side, a nested offer is independent of the offer that invoked it.
  A service manager over a custom router still registers procedures one at a time.
- **Breaking:** on the TypeScript side, use one compatible set of request, result and notification
  payloads per procedure on a shared client. Use a separate client for incompatible definitions.
  The TypeScript and C# sides identify Protobuf messages by full name. The Rust side's dynamic
  codecs also distinguish the descriptor pools used to read and write the payloads.
- **Breaking:** on the TypeScript side, a facade's `sessions` can hold defaults or the factory
  that builds the sessions. Before calling it, narrow it with `typeof sessions === 'function'`.
- **Breaking:** beadc's OpenAPI documents include only schemas reachable from their routes
  (transcoding 11.7). Regenerate clients from the route-scoped document. Get contract-only types
  from the Protobuf generator or describe them in your own OpenAPI document. A Protobuf
  `Any` can name a message outside the document.
- `openapi.out` leaves a service that holds commands alone out of its title, its version and its tags, as a
  gateway's document does. A contract with no route keeps every service there (transcoding 11.2).
- **Breaking:** on all three sides, a hand-written service server or client must use one service
  ID and give each procedure name one address. Names compare without ASCII case (spec 16.6).
  Split a mixed list into a service server and client binding per ID, and split a repeated name
  across bindings if it must keep both addresses. Offer the resulting services separately and
  give each the hooks its own procedures name.
- The spec skips callbacks removed before the payload finishes reading and callbacks whose
  payload cannot be read. It emits one debug step per notification (spec 17.2, debugging 4.2).
- **Breaking:** on the Rust side, a subscription or a publication an MQTT 5 broker refuses fails with
  `BrokerError::Denied`. It failed with `BrokerError::Failed`: match `Denied` where you handle a refusal.
- The documents are brought to 0.22.0: the records, their index, the matrix and the root README state what
  0.22.0 carries as what holds, and the index keeps what is ahead.
- The guides use 0.22.0's image, tarball and packages. Your first service installs Bead by its release's
  address and says what to commit. The recipes say what happens to an authenticated connection whose
  provider has no token any more.

### Fixed

- On the TypeScript side, a notification registered without a callback is refused by a `ProgrammerError` before anything
  is sent. It subscribed, then failed with a `TypeError` at each notification.
- beadc's Rust output compiles where an rpc is named `Get` or `Made`. `generate` writes each service's file again, with
  no change to what a program calls.
- beadc's output compiles for more names that meet its own. A wiring takes a transport key such as `self`,
  `class` or `mqttBroker`, and a client key that spells a service's name with another, as `main` over `Audit`
  beside the service `MainAudit`. A C# output takes an rpc named `Served`, `Called` or `HttpRoutes`, a service
  named `TData`, and a key or a service that names a member of `object`. For C#, beadc refuses the names it cannot
  keep clear, `NAME_TARGET`: the server key `servedProcedures`, and a message named `HttpRoutes` or
  `ServedProcedures` in an output that declares that class.
- `beadc init`, in the C# layout `procedure`, gives the resolver of an rpc named `Of` a factory named `Of_`, so the
  project compiles.
- `beadc check` reports `NAME_TARGET` when a service can generate a reserved C# runtime class
  such as `JoinedTransportServer`, regardless of the configured outputs.
- The realtime cookbook uses the TypeScript session identifier accepted by `endSession` and
  reports a Rust session deletion error before answering a sign-out. The getting-started browser
  client uses bracket access for its DOM data attribute.
- Under `clean: true`, `beadc generate` takes out a leftover TypeScript message file whose `.proto`
  opens with a comment, such as a licence. It left the file and said nothing.
- Under `clean: true`, on a system that folds case, `beadc generate` keeps a file it has just written when
  its `.proto`, or a folder of the output, was renamed by its case alone. It deleted the file, and the next
  run wrote it back. The same holds from beadc's image, and for two outputs whose folders a link makes one.
- On the C# side, an AMQP adapter's start stopped as its sessions begin fails with its stop. Its error
  sometimes named a session's end instead.
- On the C# side, a broker participant's reconnection that a stop ends always names that stop as its
  cause. It sometimes named a cancelled task instead (spec 15.21).
- On the C# side, the HTTP transport and gateway send no 100 to an HTTP/2 request whose
  `Content-Length` is 0, even while its stream stays open (spec 15.12).
- The DevTools extension keeps a subscription's notifications in its one row of Calls after Clear, or
  when the panel opens after the page. Each notification took a row of its own, and the subscription
  read as a request still waiting.
- A second `beadc init` adds to a side that `beadc.yaml` writes on one line, `client: { … }`, inside its
  braces. With `--procedure`, it replaced that whole line, and the procedures went to the side above it.
  With a transport, it failed on the YAML it had written.
- A second `beadc init` takes no line out of a service's `beadc.yaml`. With `--procedure`, over selectors written
  a line each, it took out the line under them, a `client` or a `gateway` on one line, and said nothing. It adds
  in the form the file is written in, and each comment stays with the line it was written for.
- A second `beadc init` refuses a choice it cannot add to `beadc.yaml` as it is written, over an alias say, and
  names it. It gave that choice to another side or another output, or to none, and said it was added.
- `beadc init --procedure` refuses a procedure that a side of `beadc.yaml` leaves out by a selection init does not
  add to: an `exclude`, a `kind`, a list of selections or `[]`. It said `wrote beadc.yaml` or `nothing to add`, and
  the side went without it. A side whose one `include` list lacks the procedure takes it, whatever the other holds.
- `beadc init` gives a side it adds the whole selection of the side already there, unless that is `[]`. It kept the `include` alone, so
  a client called procedures its server had excluded.
- A second `beadc init` identifies a Bead runtime at a different release. `BEADC-TODO.md` gives
  the manifest line to replace and its replacement with your settings kept. For an unrecognized
  dependency form, it gives the line to match.
- `beadc init --language`, in a contract's folder, keeps the outputs you wrote in `beadc.yaml`, and puts the
  service's after them. It replaced them all, comments with them, and said nothing. It refuses an output that
  has the service's folder.
- The lines a second `beadc init` gives for a file you own have three lines of context on each side,
  as `diff -u` does, and more above where another part of the file has the same. With one, several
  places in `main` could match.
- A Rust project `beadc init` writes names `buffa-types`, which a message with one of protobuf's own
  types needs.
- On the C# side, a stop called once an MQTT 5 broker's CONNACK is read sends its DISCONNECT, so that
  broker publishes no will.
- On the C# side, over MQTT 5 and AMQP 1.0, a broker participant stopped and started again while its
  adapter still tells the loss of its last link stays linked. It could stay down with nothing
  reported, or fail that start. Its stop waits until that loss was told, `ConnectTimeout` at the most.
- On the TypeScript and C# sides, a listener of an adapter's down that throws no longer keeps it from
  the listeners behind it, a broker participant among them, which believed itself linked. What it
  throws is dropped, as on the Rust side.
- On the TypeScript side, a broker participant records name refusals as a `report` on its trace
  when its group returns under `maximumConnections`.
- On the TypeScript side, a participant reports errors thrown by its debug listeners to its own
  error listeners. It reports ordinary participant errors before its server transports do.
- On all three sides, the last disposed server transport keeps hearing its broker participant's
  reports while it has no replacement (spec 15.1). Detach its listener or wait for participant
  disposal before closing the resources the listener uses. On the TypeScript and C# sides, a
  disposed broker transport is released while its participant lives, subject to that report duty.
- `beadc check` refuses a command whose resolved admission asks a hook (`ADMISSION_HOOK_COMMAND`).
- Every generated OpenAPI operation lists a 401 response with `WWW-Authenticate` for a credential that does not hold.
- On the Rust side, dropping an unread gateway response at a zero HTTP/2 window frees its Bead
  connection and request slot. Stopping a gateway closes the HTTP/2 session or HTTP/1.1 connection
  when it still has an unread response to write.
- On the Rust side, a stopping server closes its HTTP/2 session two seconds after its last
  responses finish or are dropped.
- On the TypeScript side, an early answer releases its request even if the socket upgrades to
  WebSocket. An unread request body keeps its own read deadline.
- On the C# side, a WebSocket arms its message rate's timer before charging a nonfinal frame
  to the read budget. An application observing the charge can advance its clock and the timer
  already holds the message to its rate.
- On the C# side, a malformed trailer rejected by Kestrel gives 400. A fault of a stream a
  mounted middleware puts in the body's place gives 500, and an `IOException` of that
  stream still gives 400. An accepted opaque non-ASCII trailer can pass through.
- On the Rust side, a gateway mounted by `HttpGateway::answer` answers 500 and reports the error when a stream the
  application put in the body's place fails. It cut the connection and reported nothing. A body the application
  wraps in a type of its own is read as hyper's: a chunk HTTP cannot frame is answered 400.
- On the C# side, a gateway mounted under ASP.NET Core's test server answers its routes. It answered 404
  to each, since that server gives no raw target.
- On the C# side, a cookie that holds an octet that is no UTF-8 no longer ends the HTTP/2 session, with
  every other request on it.
- On the C# side, a `Connection` that lists a control character or an octet past ASCII beside `close`,
  `keep-alive` or `upgrade` is answered 400, as on the TypeScript and Rust sides.
- On the C# side, a connection whose session opens while its message is still being taken stays open past
  the server's own `ConnectionInactivityTimeout`. A loaded server could close it there, with its calls,
  though its session was live.
- On the C# side, a connection whose session one thread ends as another stores it closes past the
  server's own `ConnectionInactivityTimeout`. A silent one could stay open for good.
- A custom C# or TypeScript server refuses a service that asks for a session unless the server
  supplies `RequireSession` or `requireSession`. Supply that admission before offering such a service.
  In 0.21.0, a procedure whose only rule asks for a session admitted every call when that admission
  was missing.
- On the C# side, over a router you wrote yourself, what a resolver notifies to its subscribers in a call
  that comes before its registration returns is sent. It was lost, with nothing reported.
- In an OpenAPI document, a commented field keeps what its form's description says: the range of a 64-bit
  integer, of a `Duration` or of a `Timestamp`, and what an `Any` holds. The comment replaced those words
  (transcoding 11.9).
- The warning `HTTP_ANY` says that a gateway writes an `Any` of any message its definitions hold. It named
  the blueprint's messages alone.
- DevTools escapes control characters in what a peer sent: a failure, a payload, a violation's bounds, a
  parcel's recorded fields, a broker's reports, and the names, topics and connection handles of its views.
  Text already escaped stays readable, and what is copied is copied as it came.
- On the C# side, registering a notification with both an incompatible window and incompatible
  payloads reports the window conflict first.
- On the C# side, where one callback is registered twice, `Unregister` takes away the registration it was
  called on, as on the two other sides. It took the earliest, and the order of the callbacks changed.
- On the C# side, `GetNotification` given a window below 1 names `dependencies` in its `ArgumentException`.
  It named `made`, which is no parameter of the method.
- On the Rust side, two threads that ask for a notification at once, for the first time, are given the
  same one. Each could be given its own, and the second to register was refused.
- On the Rust side, a notification's callback that takes another registration away as it is dropped no
  longer blocks its thread for good, when it is unregistered or its connection closes.
- On the Rust side, a client you drop frees the notifications it asked for, with their codecs. They stayed in
  memory until the process ended. A callback you registered goes once you dispose of the client.
- The TypeScript AMQP adapter sends each frame as it is written. Nagle's algorithm was left on for its
  connection, so a small frame could wait for the acknowledgement of the one before, as neither the C#
  adapter nor the MQTT ones let it.
- A client's connect whose OPEN its broker refuses fails by that refusal on every side when the broker ends
  the link right behind it, as HiveMQ CE does over MQTT 5. It failed as one whose link was lost, and named no
  refusal. A parcel refused just before its link is lost is reported as well.
- Over AMQP 1.0, a server's start whose name its broker refuses fails by that refusal when the connection ends
  right behind it, and so does a client's connect. The start settled as if its name were held. A participant's
  start whose inbox its broker refuses names that refusal too, also where RabbitMQ refuses it by its permissions
  and ends the management's session instead of answering.
- On the C# side, an AMQP link lost before its inbox is attached, while a publication is written, or while its
  stop waits for a publication's outcome, fails that call as lost. Its message said that the broker had refused
  it.
- On the C# side, a publication over AMQP 1.0 keeps the outcome its broker gave when the connection ends right
  behind it. Under load it sometimes failed as lost, and a connect to a name nobody serves with it.
- On the TypeScript side, an AMQP inbox let go and asked again while its link is up fails with
  `BrokerDeniedError` when its broker ends its session. It failed as if the link had been lost.
- On the C# side, an inbox its broker's management refuses fails its start at once. The start waited for that
  management's session to end, and failed by its timeout, naming no refusal, where the broker never ended it.
- On the C# side, an AMQP link its broker closes fails its calls and its start in the words of that CLOSE. They
  often said that the library had closed it, with no error.
- On the C# side, an AMQP link whose broker ends a session under several calls at once refuses only what that
  session held. Its library could answer that end on the next session, which RabbitMQ then ended too: publications
  the broker had not refused failed as refused, one could wait for ever, and a name attached again could cost its
  link. A name subscribed beside one its broker refuses, or as another is let go, could fail or lose its link in the
  same way.
- On the C# side, a publication over AMQP 1.0 given up by its cancellation token leaves every other on its session
  to settle. Its library could lose track of those behind it, which then waited for ever.
- On the Rust side, the report of a name its server does not serve holds its adapter's error as its source, so
  that `BrokerError::Denied` is found beneath it, as on the other sides.
- An MQTT 5 link ends on every side on a packet too short for its Packet Identifier, or of a Packet Identifier
  of 0. On the TypeScript side, a PUBREL too short for its own threw past every listener, which ends a Node
  process that handles no uncaught exception. That side kept its link on an identifier of 0 and on a short
  PUBACK or PUBLISH, and the C# side on an identifier of 0 but in a PUBREL.
- On the C# side, an MQTT 5 link whose broker writes a DISCONNECT with its CONNACK is lost before the
  participant asks its inbox over it, so it counts toward no `MaximumAttempts`, as on the other sides.

## [0.21.0] - 2026-12-27

### Added

- A first guide, `docs/guides/first-service.md`: what `beadc init` writes for a TypeScript server and
  client, run as it is, then a call of the reader's own. The READMEs and the page link it first, then the
  getting-started guide.
- A client connects by itself on every side: `client.Connect(options)` in C# and
  `client.connect(&options)` in Rust, as `client.connect(options)` in TypeScript. Each transport
  supplies the type of its own connect options.

### Changed

- The spec moves to 0.24.0 (`spec-v0.24.0`), the debugging companion, `spec/debugging.md`, to 0.15.0
  (`debugging-v0.15.0`), and the transcoding companion, `spec/transcoding.md`, to 0.13.0
  (`transcoding-v0.13.0`).
- **Breaking:** on the Rust side, `Client<T>` names its transport. `Client` alone holds any
  transport, by `client.into()`. `ClientTransport` gains `ConnectOptions` and `connect`, so a
  transport's `connect` needs the trait in scope. `Client::transport()` gives `&T`.
- **Breaking:** a transport an application writes gives its state through `isOpen()` and
  `isClosing()` in TypeScript and `ReadyState` in C#.
- **Breaking:** a TypeScript `IClient` that names no transport no longer connects. It took any
  options.
- **Breaking:** a wiring's broker client has no `transport` of its own: it is `client.transport`.
- **Breaking:** the contract of the generated code is 12. Generate again with this beadc. The Rust
  runtime no longer holds `GENERATED_CODE_SUPPORTS_VERSION_11`, so Rust code an earlier beadc wrote
  fails its build on that name.
- **Breaking:** on the C# side, `MqttBrokerAdapter` and `AmqpBrokerAdapter` are no longer
  `IAsyncDisposable`, as on the other sides. Dispose of the participant. Stop an adapter you start
  yourself.
- A connect or reconnect made after its client's dispose is refused with `the client is disposed`.
- On the C# and Rust sides, a call made while its client connects, just before the client's dispose,
  mostly fails unsent, as on the TypeScript side. On the C# side, one made on a client that never
  connected mostly fails as a disconnection and counts `closed`.
- `beadc init` writes a TypeScript project without `skipLibCheck`: its compiler checks the
  declarations of the packages the project installs.
- A broker server transport's dispose gives its names back to its participant as it settles. Another
  server transport of that participant may take them. A stop keeps them.
- An OPEN to a name its broker did not let go is dropped if the server transport is disposed,
  stopped or unstarted. It asks the let-go again. The client waits for another participant's answer
  or for its connect timeout.
- Over MQTT 5, a start lets a name go before it serves it alone where its broker holds it in its
  group, or the reverse. The start fails where the broker refuses the let-go. The participant's
  stop frees such a name.
- On the C# side, a broker client's connect cancelled or timed out before its participant stops
  throws the `OperationCanceledException` or `TimeoutException` of that end.
- On the C# and Rust sides, a broker client's connect whose broker refused its OPEN or said that
  no participant serves the name can fail by an end that arrives before the connect reads that
  answer, as on the TypeScript side.
- A WebSocket waits for the echo of its ping from the last read of a message. The heartbeat ends
  when the closing handshake begins, and the close timeout bounds the connection from then on. On the
  C# side, a peer that has not read what waited by then loses it, as on the other sides.
- The OpenAPI document beadc writes refuses a day its month does not have, such as `2026-02-30`.
  The schema and the gateway apply the same calendar rule.
- Over MQTT 5, every side ends its link on the same packets: one whose first byte no broker sends a
  client, an AUTH among them, its broker's DISCONNECT as it is read, and a WebSocket message of text.
  It fails its start on a packet before the CONNACK, on a CONNACK whose reserved flags are set, and on
  an upgrade that does not name the subprotocol `mqtt`, each named by the same words.
- Over MQTT 5, every side drops a message of QoS 2, completes its exchange and keeps its link. The
  TypeScript and C# sides handed it on, and the Rust side lost its link and linked again without end.
- Over MQTT 5, a start that fails on a CONNACK of Session Present 1 sends a DISCONNECT of 0x82.
- The documents are brought to 0.21.0: the records and their index state what 0.21.0 carries as what
  holds, the contract of the generated code among it, and the index keeps ahead what this release leaves.
- The guides use 0.21.0's image, tarball and packages. The getting-started project checks its types
  without `skipLibCheck`, and its page takes Node's types beside the browser's. The recipes' C# and Rust
  tests connect by the client.

### Fixed

- An AMQP 1.0 adapter reports its link down from the stop's call. Deliveries it handed on still
  count as unsettled until they settle or their link ends.
- On the C# and Rust sides, an in-memory connect under way no longer opens once its client's dispose
  was called. Disposing a client with no open or closing connection ends its transport within the
  call.
- The TypeScript package's declarations compile in a project whose `lib` leaves out `DOM`. Three of
  them named its types, `JsonWebKey`, `TextDecoder` and `BodyInit`, so such a project had to set
  `skipLibCheck`.
- On the Rust side, a name taken again after its transport was dropped is served in the group the
  new transport asks for.
- On the C# and Rust sides, a server's start made while its participant connects anew settles, and
  that link serves its names, as on the TypeScript side.
- Over a broker, a connect ended twice before it settles fails by the first end, as it does over the
  other transports: its participant's stop, its server's refusal and its server's close count among
  those ends (spec 15.15, 15.21).
- On the TypeScript side, a connect cancelled as it opens fails cancelled over every transport.
- A reconnection over a broker names its participant's stop as its cause when the stop comes first.
- A WebSocket and an MQTT 5 WebSocket answer a ping read between their own close and their peer's
  close, as RFC 6455 asks.
- The Rust WebSocket sends its own close when its peer closes with messages waiting. The close follows
  the messages its socket took.
- Over MQTT 5, on the TypeScript side, an adapter's link taken over while its application holds a
  message unsettled is told taken over, where it was told lost.
- On the C# side, an MQTT 5 link whose broker has stopped reading ends at once on a DISCONNECT behind
  a PUBREL, told taken over on a 0x8E. It stayed up until its connection closed or its Keep Alive ran
  out, then was told lost.
- On the C# side, an MQTT 5 link over TCP or TLS begins no packet once it is lost. A PUBCOMP, a PINGREQ
  or a stop's DISCONNECT could follow the PUBLISH that loss had cut, and the broker could then deliver
  that message with their bytes at the end of its payload.
- On the C# side, an empty binary WebSocket message no longer ends an MQTT 5 link.
- Over MQTT 5, a stop answers no PUBREL read once its DISCONNECT is asked. The C# side wrote a PUBCOMP
  behind that DISCONNECT, and the TypeScript side could end its stop with no DISCONNECT, its will
  published.
- Over MQTT 5, a publication at most once is told taken once it is written, or failed where its link
  ends first, on every side. The TypeScript side told some failed that its broker then read, and over
  TCP it took a burst asked in one turn while its broker read nothing. In a page it took some that its
  WebSocket was never given, or that its browser dropped once its broker's close had come. Over TCP
  and TLS it now writes one packet at a time, which halves the rate of a burst of small publications,
  or worse on Windows.
- Over MQTT 5, a link that ends on a packet its client cannot read first hands on every message read
  before it. The TypeScript and C# sides could drop some of them. The TypeScript side could
  also drop messages that its broker's end of the connection came right behind, a WebSocket's close
  in Node or in a page among them.
- On the C# and Rust sides, an MQTT 5 link's first Keep Alive runs from its CONNECT. It ran from its
  CONNACK, so a late CONNACK could put its first PINGREQ past what its broker allows.
- On the C# side, an MQTT 5 link whose broker reads nothing is lost within one and a half Keep Alives,
  whatever its application goes on publishing. It stayed up and held each publication.
- On the Rust side, no end of an MQTT 5 link resets its connection, which lost publications already
  taken. An MQTT 5 stop goes to its end once asked, though its future and every handle on its adapter
  are dropped: it sends its DISCONNECT, and no will is published.
- On the C# side, a broker's adapter given a client certificate lets go of its private key at each
  link's end. On Windows, disposing of its participant left that key in a file of the user's profile.
- An AMQP adapter's stop asked again while the first runs settles with it, and a start is refused until
  then. The C# side asked its broker to delete its inbox a second time. The TypeScript side settled the
  second stop, and opened a new link, while its broker still deleted that inbox.
- On the C# side, the connection of an AMQP 1.0 link ends with its start when its broker never answers,
  and 5 seconds after its link at most when its CLOSE is unanswered. The first stayed open for good, the
  second for twice the `IdleTimeout`.
- On the C# side, a broker adapter whose `Down` listener throws lets go of its link's private key and
  client all the same.

## [0.20.0] - 2026-12-26

### Changed

- The spec moves to 0.23.0 (`spec-v0.23.0`), and the transcoding's companion, `spec/transcoding.md`,
  to 0.12.1 (`transcoding-v0.12.1`). The debugging companion stays at 0.14.0.
- On the C# side, `HttpCaller` refuses a null value with an `ArgumentNullException` that names it,
  whatever its payload's encoding. A `json` or a `raw` one threw a `NullReferenceException`.
- **Breaking:** the TypeScript side's optional peers start at the version its tests run: `ws`
  `^8.23.4`, where it took `^8.23.0`, `mqtt` `^5.18.1`, where it took `^5.17.0`, and `undici`
  `^8.14.1`, where it took `^8`: mqtt 5.18.1 fixes two vulnerabilities and undici 8.14.1 thirteen. A
  service `beadc init` writes takes the same ranges. `node tools/check-examples.mjs` holds each peer
  to the version `yarn.lock` gives its tests, so an update of one moves the other.
- The TypeScript wiring beadc writes no longer requires a WebSocket client's options: `client` is
  optional there, as it is over HTTP and in the C# wiring; the Rust one takes
  `WebSocketClientOptions::default()`.
- `BEAD_INTEROP_REQUIRED=1` asks for the whole interop over WebSocket and HTTP; a broker's has its own
  variable. The TypeScript and C# tests against the Rust server fail where they skipped when
  `BEAD_INTEROP_RUST_SERVER` names no server, and the Rust client's trials run. `BEAD_INTEROP_RUST`,
  which asked for those trials, is gone.
  `tools/ci-scope.mjs --run` sets the variable where CI's job does.
- The README is a short introduction to Bead. [Installing Bead](docs/guides/installing.md) has each
  language's install and the checks of a release's archives, [Building Bead](docs/building.md) how each
  part builds and tests, and [`spec/README.md`](spec/README.md) the conformance files and how to change
  one. The guides, each language's README and beadc's are shorter. The `BEADC-TODO.md` that `beadc init` writes names the new install guide.
- The documents are brought to 0.20.0: the records, their index, the matrix and the READMEs state what
  0.20.0 carries as what holds, and the index keeps ahead what this release leaves.
- The guides for teams take 0.20.0's image, tarball and packages, and their scenario is built and run
  again against them. The getting-started guide gives the C# server's project file whole, where its
  `dotnet add package` failed for want of one. A check that fails in the archives' block no longer
  closes the reader's shell.
- **Breaking:** on the Rust side, `SessionManager`'s `touch`, its two `update_*_inactivity_timeout`
  and its two `reset_*_inactivity_timeout` give a `CallError::Refused` when the clock refuses their
  timer, and the timer before it runs on. An update gave `None`, as for a connection with no session,
  a reset said nothing, and a touch closed the connection.
- The refusal of `origins: ['*']` on the TypeScript and Rust sides, DevTools' labels and the names of five
  cases of `spec/transports.json` are written with the straight apostrophe. The comments of beadc's C# and
  Rust wirings say what the TypeScript one says.
- The gates refuse a test skipped on every run that `docs/support.md` does not declare, a reason of
  `tools/twins.tsv` that says `Differences,` and names no row of them, a curly apostrophe, and a
  null-forgiving operator in the C# side's `src` (BEAD001).
- **Breaking:** on the TypeScript side, and in memory on the Rust side, a transport client is
  reconnecting as its `reconnect` event is told, as on the C# side (spec 15.15). A `send`, a
  `disconnect`, a `connect` or a second `reconnect` made by a listener is refused, and a dispose made
  there tells no close. A listener that closed the old connection cleanly there no longer can:
  disconnect before reconnecting.
- **Breaking:** the WebSocket and HTTP transports of every side refuse a text message given to `send`,
  as those in memory and over a broker do (spec 15.1). The TypeScript side sent it as text, the C# and
  Rust sides as bytes. A server that sends back what it hears has a rejection to catch when a peer
  sends it text. On the TypeScript side, a server refuses text for a connection it no longer holds
  too. A joined server still lets go in silence what is sent for a handle none of its transports drew.
- **Breaking:** an HTTP gateway and an `HttpPolicy` refuse a `minimumBodyBytesPerSecond` of 0, which
  0.19.0 took as no rate. A body that stalls past its grace now ends in 408 on every gateway, and no
  setting turns this off; 1 is the slowest pace.
- On the C# side, a cancelled connect over a broker, WebSocket or HTTP throws an
  `OperationCanceledException`, where it threw the derived `TaskCanceledException`. A
  `TimeoutException` of a connect has no inner exception.
- A reconnection whose clock refuses to arm a timer ends at once on every side, with what the clock
  refused as its cause. The TypeScript and C# sides went on to their last attempt when the delay was 0.
- A cancelled connect says "the connect was cancelled" on the TypeScript and C# sides, as on the Rust
  side. The TypeScript `CancelError` had an empty message, and the C# exception the platform's, which
  it localizes.
- The documentation of a transport's `send` says who owns the bytes: the transport, from the call on.
- A TypeScript or C# service that `beadc init` writes has its generated code in `generated/`, where it
  was in `gen/`, as Rust has it in `src/generated/`. A project already written keeps the folder its
  `beadc.yaml` names.
- `examples/hello` has one output a language, at the paths `beadc init` writes, its messages written by
  beadc. `messages: external` is built and played over hello's own sources by
  `tools/hello-external.mjs`, from a project under each side's `tools/`, and beadc's README says what a
  project's own build writes in each language.
- `examples/hello` runs over the wiring beadc writes. Each half is one program that serves, calls itself
  and prints what each call gave, where it took `serve` or `call`. Its pairs and their transcript are
  `tools/hello-pairs.mjs` and `tools/hello-transcript.txt`.
- The demo's Code view shows `examples/hello`'s resolver, its calls and its `main`, in place of its server
  and its client.
- **Breaking:** on the TypeScript and C# sides, a call takes its payload and its options together:
  `hello.sayHello(payload, options?)`, `hello.notifications.countDown(payload, callback, options?)`. A
  second pair of parentheses no longer compiles. In JavaScript, one still sends the call, or
  subscribes, and then throws a `TypeError`: do not retry on it, or the call runs twice.
- **Breaking:** `createServiceServer` and a generated server class take no session type. The C# side
  has `IBeadServer`, which `IBeadServer<TData>` extends.
- **Breaking:** each side stops exporting parts of its inside.
  - On the TypeScript side, `emit` and `removeAllListeners` go from the transports, the routers and
    the managers; take a listener off with `off`. `createClient`, `createServer` and the facades take
    no `router` and no `services`, and a JavaScript application that still gives one is told nothing.
    A server's `sessions` stay. The entry `./notification-manager` goes, and the functions that make
    a transport, `createTransportClient` and `createTransportServer`: write yours by its interface.
    So do the functions that read or set a transport's ready state, the gateway's templates and
    problems (`parseTemplate`, `templateOf`, `problemOfFailure`, `problemOfRefusal` and theirs),
    `createTimers`, `generateHandle`, `resolveRequestOptions`, `isFieldValue`, `OwnFailure`,
    `IServerSentEvent` and a metrics registry's `attach`. A registry of your own is refused: give the
    one `createMetricsRegistry` makes.
  - On the C# side, `HttpTemplate`, `HttpSegment`, `HttpSegmentKind`, `HttpVariable`, `HttpPath`,
    `HttpEvents`, `HttpProblem`, `HttpProblems`, `ProblemContext`, `FailureArising`, `OwnFailure`,
    `ServerSentEvent` and `Registrar` go.
  - On the Rust side, `JwtVerdict`, `JwtRefusal`, `JwtAgainst`, `JwtSessionIdentifier`, `CallAsked`,
    `EnvelopeAsked`, `FilterKeeper`, `CallEnding`, `NotificationSeries`, `ResolverSeries`,
    `RouterMetrics`, `OwnFailure`, `ServerSentEvent`, `is_field_value` and
    `MetricsRegistry::attach` go.
- **Breaking:** names that change. On the TypeScript side, a broker participant's
  `transportClient()` and `transportServer()` become `client()` and `server()`, and the option
  `group` of a broker server becomes `isInGroup`. On the Rust side, `response.result` and
  `response.failure` become `response.answer` and `response.fail`. On the C# and Rust sides,
  `JoinedServerTransport` becomes `JoinedTransportServer`.
- **Breaking:** the contract of the generated code is 11. Generate again with this beadc.
- **Breaking:** a command names its connection by `to`:
  `hello.to(connectionHandle).command.askName(payload, options?)`. Its options have no
  `connectionHandle`, and a service's server no `command`. A service manager's command does the same:
  `getCommand(…).to(connectionHandle)(payload, options?)`.
- **Breaking:** the option `exclude` of `notify` goes:
  `hello.toOthers(connectionHandle).notify.countDown(payload)` leaves a connection out. An
  application that still gives `exclude` notifies that connection too, and is told nothing when it
  is written in JavaScript, or in TypeScript with options that reach the call by a variable.
- **Breaking:** a transport's `error` with no connection gives `undefined` on the TypeScript side and
  `null` on the C# side, where it gave an empty string. In TypeScript, a test for `''` no longer
  compiles; a JavaScript application, which no compiler warns, tests for `undefined`. In C#,
  `connectionHandle.Length` warns, and throws if the warning is ignored.
- On the TypeScript side, a server finds `node:http` and `ws` itself: `createServer` and
  `WebSocketServer` are optional. **Breaking:** a gateway's `listener` leaves its host every path it
  does not serve, whether or not it was given `createServer`, and its `start` listens without one.
- **Breaking:** beadc refuses a message named `<Service>Outbound`, the name of a type it generates.
- **Breaking:** the filter of `notify` reads the subscriber's session, `session`, with its data, its end
  and its identifier; `identifier` moves into it. A subscriber in no session has none. After a renewal,
  a `JWT`'s session gives the data of the token that ends last, and an `ELSEWHERE`'s that of the call
  that came last, or none once that credential has ended (spec 13.10). On the Rust side, the filter of a
  router's own `notify` reads the same `Subscriber`: `NotifyRequest.filter` takes a `SubscriberFilter`,
  where it took a `NotifyFilter`, a closure of the handle and the identifier.
- **Breaking:** a `JWT` that a relay verified no longer moves the end of its session on this side's
  connection when its `aud` does not name this side (spec 13.10). A client that renews such a token by
  relayed calls alone loses its subscriptions at the end of the last token it presented to this server.
  One whose `aud` names both goes on as before.
- **Breaking:** a WebSocket connect takes its credential by one option, `credential`: the credential,
  or what gives it at each attempt. `credentialProvider`, `CredentialProvider` and
  `credential_provider` go. In C#, a function is given as `new(Renew)`; in Rust, the value by
  `Some("…".into())`. An application that still gives `credentialProvider` connects with no credential
  and is told nothing when it is written in JavaScript, or in TypeScript with options that reach the
  call by a variable of no declared type or by a spread.
- **Breaking:** in a wiring's options, a service's `server` is a function of the server, and gives the
  service's `options` and `resolvers`.
- **Breaking:** a transport server's stop or dispose that comes as it starts ends that start. The
  start fails, "the transport server stopped as it started", what it bound is let go, and the server
  may start again after a stop. The stop was refused, "the transport server is starting", and a
  dispose, a server's own among them, failed with those words and left the transport listening.
  Handle the failure of a start you do not await.
- **Breaking:** a server's dispose disposes its transport, as a client's does: a start of that
  transport after it is refused, "the transport server is disposed". It stopped the transport, which
  could start again with no server behind it. A later dispose settles with the first and gives its
  outcome. To start the transport later, stop it and keep its server. A transport of your own that
  has a dispose is disposed and no longer stopped, so its dispose stops it first; one that has none
  is stopped, as before. On the TypeScript and C# sides, a broker participant keeps the names of a
  disposed server. To serve one again, dispose the participant too, or give the server a transport
  object with no dispose. A transport of your own that awaits its server's dispose from its own
  dispose never settles: give the server a transport object with no dispose.
- **Breaking:** on the Rust side, `dispose` is a method of `ServerTransport`, which calls `stop`
  unless a transport gives its own. The four servers' own `dispose` moves there, so a caller brings
  the trait into scope, as for `stop`. A `dispose` that your transport has beside the trait is not
  called: move it into the `impl`. `JoinedTransportServer` has one, which disposes every transport
  it joined, as on the other sides.
- A WebSocket or HTTP server refuses 503 `busy` a connection that comes before its start settled. On
  the TypeScript and C# sides, it could take one on the first loopback while it bound the second. On
  the Rust side, over HTTP, it closed such a connection unanswered.
- **Breaking:** on the Rust side, `RouterClient::dispose` and `RouterServer::dispose` give
  `Result<(), RouterError>`, as every other dispose of a layer does. The error is what the transport
  panicked with as the router let go of it, and each dispose gives it. Handle it where you awaited
  the future alone. The router's `error` no longer hears that panic, so a dispose whose future you
  drop tells it nowhere.
- **Breaking:** a gateway's start that its stop or its dispose meets fails, "the gateway stopped as
  it started", where it gave its address. Its own listener takes nothing once its stop began, and a
  second dispose settles with the first.
- On the TypeScript side, an admission that answers its own call and then refuses it now sends the
  refusal, as the other sides do. It sent the answer.
- On the Rust side, a clock that refuses one of a router's timers no longer ends the whole router.
  What that timer bounded ends alone, or keeps the timer it had, and the refusal is told on `error`.
  A transport that panics as it is asked about a connection or a procedure has its call refused
  `PROCEDURE_FAILED`, where it was `SUBSCRIPTION_UNSUPPORTED`, `SERVICE_UNKNOWN`,
  `PROCEDURE_UNKNOWN` or, for a relay's target, `DESTINATION_UNREACHABLE`.
- **Breaking:** the message of a `PAYLOAD_INVALID` failure gives its violations,
  `from: must be less than or equal to 10 (int32.lte)`, each piece escaped once, where it gave the
  detail's JSON escaped (spec 7.7, 7.8). A detail with no closing line says `the count not given`. A
  program reads the violations from the detail, as before.
- `errorLineOf`, `ErrorLine.Of` and `error_line_of` give any error's message as one line a terminal can
  take. The projects `beadc init` writes use them in place of a function of their own.
- `on` takes a service's whole set of resolvers, on the server and on a client that answers commands,
  for an application that wires itself: `hello.on(resolvers)`. The wirings beadc writes call it too.
- A `beadc.yaml` may hold a `wiring` on each of its outputs. 0.19.0 refused such a file as
  `WIRING_TWICE`; it is taken now, and the code is gone. `beadc init` refuses to add to a folder that holds several.
- `beadc init` writes a TypeScript resolver's definer in the resolver's own file, and no
  `<service>.resolver.ts`.

### Added

- `to`, `toEach` and `toOthers`, on a service's server and a resolver's second parameter: one
  connection, those of a list, every one but one. `filter` combines with each.
- A generated `helloDefiners<Dependencies>()`, by which a TypeScript resolver writes no type, and
  `definersOf<Dependencies>()(procedures)` for a service written by hand. `beadc init` writes each
  resolver over the application's dependencies, on every side.
- On the Rust side, `RequestOptions`, `CommandOptions`, `RegistrationOptions` and `NotifyOptions` have
  a setter beside each field: `&RequestOptions::default().timeout(two_seconds)`.
- The demo's wire panel links the DevTools extension on the Chrome Web Store.

### Fixed

- On the TypeScript side, a client or a server built with its transport, `createWebSocketClient` or
  `createHTTPServer` say, gives its router the `intake` it is given. The option was accepted and had no
  effect.
- On the C# side, a gateway mapped with `MapBeadGateway` answers a path whose last segment has a dot, its
  document at `/openapi.json` among them. ASP.NET Core answered them with a bare 404.
- The RabbitMQ of a project that `beadc init` wrote could exit as `docker compose up` started it: its
  healthcheck, run as root, took the Erlang cookie before the server did. In a project you have, make
  the healthcheck of `amqp` in `compose.yaml` `["CMD", "bash", "-c", "</dev/tcp/127.0.0.1/5672"]`.
- On the C# side, a WebSocket client whose credential provider gives `null` fails its connect with an
  `ArgumentException`, as on the TypeScript side. It connected with no credential.
- `beadc --help` lists `init`'s flag `--gateway` and the four kinds of transport `--server` and `--client`
  take.
- On the C# side, a publication, a subscription or an unsubscription under way over MQTT as its broker
  ends the connection fails with the `IOException` of a lost link. It could fail with an
  `OperationCanceledException` that its caller never asked for, or with MQTTnet's
  `MqttProtocolViolationException` when the broker sent a packet it cannot decode.
- On the C# side, a stream whose client left a gateway writes nothing more once its exchange is over. The
  failure that ends it could be written late, on the response of the next exchange when its host reuses
  its context, as Kestrel does over HTTP/2.
- On the C# side, a client that leaves a gateway's stream while a slow write of it is being dropped no
  longer ends the server's process, nor the next exchange on the same context. It took a listener of
  the gateway's `Error` still running as the client left.
- On the C# and Rust sides, a WebSocket server drops a client that stops reading, whenever its last
  message was handed. One handed at the instant a check found nothing waiting was held to no deadline
  until another was sent. A Rust gateway's responses had the same gap.
- On the Rust side, a debug filter given as a function may cause an event of its own router. It waited
  forever on the lock it was asked under.
- On the C# side, a broker client disposed as its connect opens leaves no connection open behind it.
  A dispose that came between the two could leave its server a connection nobody would close.
- A listener that throws no longer changes what its side does, and the listeners after it are still
  called, for every event. On the TypeScript and C# sides this now holds for `activity`,
  `credentialWithdrawn`, `deprecated`, `dropped` and the sessions' events, whose throw is reported
  on the router's `error`, with the session's connection for a session's event. Such a throw could
  fail a call to a deprecated procedure, come out of `sessions.set` after it stored the session, or
  end the process from a session's timer. What a session listener throws as a message or a close
  comes is now told on the router's `error`, no longer on the transport's, and so is what a
  TypeScript client's `activity` listener throws as an answer comes. On the Rust side, a session
  listener's panic is reported with its connection.
- A notification's callback that throws before it returns no longer keeps the callbacks after it
  from being called. On the Rust side, an `async` callback that waits no longer holds back the ones
  after it.
- A server whose clock refuses an inactivity timer does the same on every side. The refusal is told
  on the router's `error` with the connection. Met as a message comes, the connection stays and the
  timer it had runs on. Met as a connection opens, or as its session or its last listen ends, the
  connection is closed. The TypeScript and C# sides left such a connection open with no timer, and
  the Rust side closed one at a message and said nothing at a listen's end.
- On the TypeScript side, what an application does with its router from within an admission, a
  notification's `filter`, `sessionOf`, `sessionTokenOf`, `onCallId`, `onSent` or a listener of a
  call's signal goes behind what the router is sending, as on the other sides. A router disposed there
  lost the answer to that call, and a session deleted in a `filter` had its subscriber told
  `SESSION_REQUIRED` ahead of the notification.
- A credential's session whose timer the clock refuses no longer notifies past its end. A renewal is
  answered, and the session keeps the end it had. A session left with no timer ends at once, its
  subscriptions with `SESSION_REQUIRED`. On the TypeScript side, the refusal could end the process.
- On the TypeScript and C# sides, a request that comes as a transfer is answered `PROCEDURE_FAILED`
  when the clock refuses its timer, and gives back what it held. It was never answered. A call whose
  call id cannot be timed as it is reserved now settles too.
- On the C# side, what a transport or a clock throws once a credential resolved fails its call and is
  reported. The call was never answered, and nothing told of it.
- On the TypeScript and C# sides, a call whose transport throws as it is asked whether it takes the
  procedure is answered `PROCEDURE_FAILED`, and the throw is reported with its connection. The call
  was never answered.
- A server's call, or one it relays, that presents no `JWT` and no `ELSEWHERE` no longer fails when
  its transport throws as it is asked whether a connection is secure or carries a credential.
- A call under way whose clock refuses its next timer goes on, bounded by the timer it had, and the
  refusal is told on `error`. It failed on the Rust side, and was left with no timer on the others.
- On the Rust side, a relay whose target is a client's router goes on when that client's transport
  panics as it is asked what a request needs. The request is answered `PROCEDURE_FAILED` and the panic
  reported. It ended the whole server.
- A call of a side's own whose transport throws as it is asked whether it is secure or carries a
  credential fails with that error, and is counted `error`. On the TypeScript side `request` threw.
  On the Rust side a server's call failed as `UNREACHABLE`, and a client's panicked in its caller. A
  client's call that presents no credential no longer asks its transport either question.
- On the Rust side, a result waits for the transfers' budget half the inactivity timeout at most, as
  on the other sides. A chunk's credit put off that end.
- On the C# side, a server's call to a connection that closed fails as a disconnection whatever
  credential it presents. It failed as `UNREACHABLE` or `SESSION_REQUIRED` for some.
- On the TypeScript side, a client's `activity` tells a notification that does not decode, as the
  other sides do.
- A connect ended twice before it settles fails by the first end on every side: its cancel, its
  dispose or its timeout. Over a broker, where a participant's stop or a server's close
  is one of the two, the end named may be the second: `docs/support.md` says which, as an open row.
- On the C# side, the exception of a cancelled connect, or of a broker client's cancelled
  reconnection, carries the token its caller cancelled. A connect ended by a dispose says the same
  words over every transport, with no inner exception. Over HTTP, and over WebSocket with a `Tls` of
  its own, it could throw an `ObjectDisposedException`.
- On the C# side, a WebSocket connect refused by its server keeps the server's status when its client
  is disposed as it fails. It said it was disposed.
- On the C# side, a callback that a handler given to an HTTP client registers on a request's token no
  longer fails or holds what ends the connection, a dispose, a disconnect or a reconnection, when it
  throws or blocks.
- A reconnection ended as its last attempt opened closes what that attempt opened and nothing else. On
  the C# and Rust sides it could close a connection its client had opened since. On every side, when
  the client was already closing that connection, the client could read closed before the close was
  told, and one connected again could read closed with its new connection open, or on the C# side
  leave the first disconnect unsettled.
- A client disposed on another thread as its connect opens closes what opened, its close told, or
  fails that connect. In C# in memory, over WebSocket and over HTTP, and in Rust over every transport,
  the connect could settle as opened and its connection be dropped, no close told. An in-memory Rust
  client could also stay open, its connection never closed.
- On the TypeScript side, a client that its own clock disposes of as its connect arms its timeout ends
  closed, that connect failed. The connect went on, and the disposed client was left open. On the
  Rust side, over HTTP and WebSocket, that dispose could hang.
- On the Rust side, an in-memory client whose server closes its connection as it opens closes with
  it. It could stay open, its connection gone.
- An HTTP client whose clock refuses it a timer after its connect loses its connection and tells why
  on its `error`. On the TypeScript side the refusal was an unhandled rejection. On the C# and Rust
  sides the client stayed open, hearing nothing.
- On the Rust side, a broker client's reconnection that was cancelled, or whose client was disposed,
  as its attempt opened settles as cancelled. It settled as a success, the cancel lost.
- On the Rust side, a connect over HTTP or WebSocket fails when its clock cannot arm its timeout. It
  went on with none.
- On the TypeScript and Rust sides, a `connect` made while a reconnection starts an attempt no longer
  passes for that attempt.
- On the TypeScript side, a WebSocket client copies the messages it holds while its socket is full. A
  buffer refilled after its `send` settled could change a message not yet sent.
- An HTTP client writes no `Authorization` for an empty credential.
- A close that fails is told unclean. The TypeScript WebSocket client's `disconnect` settles, where it
  rejected and told no close; the TypeScript and C# HTTP clients said it was clean.
- On the TypeScript side, a WebSocket client whose socket throws from `send` as it disconnects or is
  disposed of closes that socket. It could leave it open.
- On the C# side, a client in memory goes from open to closed as it closes, never through closing.
- On the TypeScript side, an AMQP link that ends as it starts says that it ended before its OPEN and
  sessions.
- A credential's session no longer kept, ended by the application or left with no subscription, ends
  with the credential of the call that opens it anew. It took the later end of the session kept before.
- On the TypeScript side, a signal given to a broker server's start, or to a broker client's
  connect, gives up that start or that connect alone, with a `CancelError`. It ended the link its
  participant shares with its other servers and clients, which failed too.
- The stop and the dispose of a joined transport ask every transport it joined, and fail with what
  one threw as it was asked. The transports after that one stayed open.
- On the C# side, a later dispose of a joined transport settles with the first and gives its outcome,
  as on the other sides. It asked each transport again, and stopped twice one that has no dispose.
- On the TypeScript side, a transport that disposes of its join within its own dispose is asked once.
  Each of those disposes asked every transport again, until the stack overflowed.
- On the TypeScript side, a broker participant that its adapter stops or disposes of while it stops
  asks that adapter once. It let go of its names and stopped the adapter twice.
- A server's dispose lets go of all it holds when its transport throws as its listeners are taken
  off, and fails with that throw. The TypeScript and C# sides stopped there, the router, the
  sessions and the transport left as they were. The Rust side said nothing of it.
- On the TypeScript and C# sides, a server disposed as its transport tells it a connection or a
  message arms no timer, and neither it nor its router keeps that connection. The router's count
  stayed, and the server's health failed for good.
- On the C# and Rust sides, a server disposed on one thread as its transport tells a connection on
  another keeps nothing of that connection.
- A message that a transport hands to a router, a server's or a client's, ahead of its dispose and
  that the router takes behind it opens no call. The router kept that call, and on the TypeScript
  and Rust sides its resolver ran though the router was disposed.
- On the TypeScript side, a server disposed by a listener as a session's end ends its subscription
  arms no timer.
- A client's dispose lets go of all it holds when its transport throws as its listeners are taken
  off, and gives that throw. On the TypeScript and C# sides, a later dispose of its router never
  settled, its calls waited for their timeouts and the transport was never disposed of. On the Rust
  side the client's router ended, and the dispose gave no failure. On the TypeScript and C# sides,
  its router's synchronous dispose throws on the first call alone, and its awaited dispose gives the
  throw each time, one made while the first runs included.
- On the TypeScript and C# sides, a server's router whose transport throws as its listeners are
  taken off lets go of all it holds, and its first dispose throws. A later one tries again to take
  off the listeners that stayed, and returns. One made while the first runs returns as well, and
  leaves each listener to the first. A server whose router was disposed so, or is being disposed
  so, fails its own dispose with that first throw, where it settled.
- On the TypeScript and C# sides, a server's router disposed cleanly throws nothing on a later
  dispose, though its transport refuses a listener's removal since.
- On the Rust side, a server's router whose transport panics as its listener is taken off tries
  again on a later dispose, whether it has a server or not. The listener stayed on that transport.
- On the C# side, a server's dispose disposes its router before it takes its own listeners off its
  transport, as on the TypeScript side. A connection that closed in between was lost to its server,
  and the end of its session was told to nobody.
- On the TypeScript side, a broker participant refuses a start that its adapter, or a listener of a
  connection's close, makes within its stop. That start settled with the link down.
- On the Rust side, a dispose that meets a panic whose payload panics as it is dropped gives an
  error. It gave `Ok`.
- On the TypeScript and C# sides, a clock that throws as a timer is cleared no longer leaves a call
  waiting for good. The throw is reported on the router's `error`, and the timer left on that clock
  does nothing when it fires.
- On the Rust side, what a transport panics with as it is paused, or as a dispose resumes it, is
  reported on the router's `error`, as on the other sides.
- On the Rust side, a turn that panics is reported, and its transport let go of, though a clock
  panics again as the router ends.
- On the Rust side, a server whose router alone was disposed goes on hearing its transport until its
  own dispose, as the other sides do. It kept the session of a connection that closed, and never
  timed one that opened (spec 13.7). Such a server is no longer let go of when you drop it, and it
  goes on closing silent connections, those of another server over the same transport among them:
  dispose of the server. To keep its transport for another, give it a transport of your own that
  gives no dispose and whose `stop` does nothing.
- A call made from a `deprecated` listener goes behind the deprecated call it was told of. It went
  ahead of it. A `deprecated` listener that disposes of its router lets that call go, where the call
  failed unsent (spec 9.1).
- On the TypeScript side, a call made from a session's listener as a message comes is sent behind
  what that message is answered with, and one made as the connection closes fails unsent, as on the
  Rust side. A listener that deletes the session as a message comes has the failures of its
  subscriptions sent behind that answer too. Over HTTP, an answer and a push go by two exchanges,
  and a client may read either first.
- A gateway's stop and its dispose end every exchange under way, its own listener's and those its
  application routes to it, as the Rust side did. Over HTTP/1.1 the client's connection is closed,
  and over HTTP/2 its stream is reset with `INTERNAL_ERROR`. On the TypeScript side, a mounted
  gateway left a call unanswered and its connection open, ended a stream by a `failure` event, and
  made the call of a request whose body was still coming. On the C# side, a gateway mapped with
  `MapBeadGateway` ended none, and a gateway on its own listener took 30 seconds to stop with an
  exchange under way or half a request received. It takes about a second at most.
- On the Rust side, an HTTP server and a gateway on its own listener keep a client that reads. A small
  answer the client had taken was judged late when a larger one behind it kept the socket busy past
  `sendGracePeriod`, and the socket was closed with everything on it. The defect was in 0.19.0. A
  small answer that a client leaves unread over HTTP/2 is held to the pace too, where it was never
  judged.
- On the Rust side, an answer that waits past its deadline over HTTP/2 has its stream reset with
  `INTERNAL_ERROR`, as on the other sides, and its `send` fails unless its bytes had reached the
  socket. Its session was closed, with every other client on it.
- An HTTP/2 session whose client reads nothing more from its socket, or never gives the session's
  window back, ends past `headersTimeout` once its last answer was written whole or dropped, each at
  its own deadline, one after another. On the TypeScript side both kinds of session stayed until
  their client went, and the `send` of an answer read whole settled only then. On the C# side the
  first kind stayed too, and the `send` of an answer caught partway failed only then: it fails at
  its deadline. The Rust side closed the first kind at the first deadline, and now leaves it that
  time, unless an answer waits at a window of exactly 0: its session still closes at that answer's
  deadline.
- On the TypeScript side, a TLS connection stays open past `headersTimeout` when another came from the
  same address and port to another address of the server. The two were taken for one, and the first
  could be closed though its handshake had ended. The defect was in 0.19.0.
- Over HTTP/2, an answer no longer loses its client for the time it waits behind another of its
  session. A client that left one answer unread could fill the session's window, and the answers
  waiting for that window were dropped first.
- On the TypeScript side, `send` fails for an answer dropped past its deadline over HTTP/2. It
  succeeded, though the client never had the answer whole.
- On the TypeScript side, an answer cut partway over HTTP/2 resets its stream with `INTERNAL_ERROR`: a
  connection that closes before its answer, a client that reads too slowly, a write that fails. The
  stream ended with `NO_ERROR`, and a browser took the part it had for the whole answer.
- On the Rust side, a disposed server or client lets go of its resolvers, its services' admission hooks
  and what they hold, a resolver still running as it ends. The dispose does not wait for them to drop.
  A destructor that panics there is reported on `error`, maybe after the dispose settled: close what
  may fail or wait by a method of its own, before you dispose.
- A project `beadc init` writes stops on SIGINT or SIGTERM while it connects or while a call waits,
  where it waited for its calls to end. One whose start fails closes its connections before it exits 1.
  Its ports are digits alone. A Rust project no longer takes a broker's password that is no Unicode text
  for absent.
- In a TypeScript project `beadc init` writes, a second Ctrl-C no longer cuts the first one's stop
  short, as in C# and Rust. The stop takes 5 s at most for a silent peer, and 10 s where the server and
  the client each have one. A host name still being looked up then holds the process until its resolver
  answers, and a second Ctrl-C ends it.
- A connect that fails says its cause, a host not found and a certificate not trusted among them: in
  TypeScript and in C#, over WebSocket and HTTP. Rust says it already. Node's global `WebSocket`, the
  TypeScript default for a host off the machine, tells no cause: give the client `ws` to read one.
- The error of a connect no longer names the user and the password of a URL. In C#, over HTTP to an
  `https` server, a proxy that refused was named with both.
- A C# program that starts a Bead server or gateway hears its own signals. Each server's host took
  SIGINT, SIGQUIT and SIGTERM, so a program with no handler outlived them, and one stopped amid its
  start could exit 1. A program with no handler now ends at once on these signals, its connections cut
  and `ProcessExit` not raised. To close them first, hear the signal by `PosixSignalRegistration` and
  call `Stop`. A server inside an application's own ASP.NET host behaves as before.
- On the TypeScript side, a resolver that is no function is refused by its procedure's name.

### Security

- `beadc init` pins Mosquitto 2.1.4, where it pinned 2.1.2: 2.1.3 fixes an out-of-bounds memory access
  in its WebSocket listener and a crash of its dynamic security plugin. In a service it has already
  written, set the image of `compose.yaml` to `eclipse-mosquitto:2.1.4-alpine`. RabbitMQ goes from
  4.4.0 to 4.4.2.

## [0.19.0] - 2026-12-23

### Added

- TypeScript custom client transports can use `ITransportClientDefineOptions.dropped` to tell the
  close of a disconnect interrupted by disposal (spec 15.15).
- `node tools/cargo-lock-align.mjs --check` checks whether the Cargo locks can use fewer
  dependency versions. Run it without `--check` to apply the alignment.
- The version gate checks a `fix/<version>-*` branch against the matching release, including its
  guide pins.
- The version gate checks that beadc, the site and the TypeScript examples declare the runtime's
  Node floor. Site CI also checks the build and deployment tests on Node 24.9.
- An implementation in another language has new conformance data to play. `spec/limits.json` holds
  the ranges of the limits and the first refusal among them (spec 12.2, 15.3, 15.11).
  `spec/vectors.json` has the groups `pathnames`, `pathnameRefusals`, `connectTargets`,
  `connectTargetRefusals` and `mqttConnect`. `spec/metrics.json` has the group
  `maximumProcedures`, the ceilings a metrics registry takes and refuses.

### Changed

- The spec moves to 0.22.0 (`spec-v0.22.0`), the debugging companion, `spec/debugging.md`, to
  0.14.0 (`debugging-v0.14.0`), and the transcoding's companion, `spec/transcoding.md`, to 0.12.0
  (`transcoding-v0.12.0`).
- **Breaking:** A disposed client transport is closed when disposal settles, even if disposal
  fails. A send or router call after disposal fails as a disconnection and counts as `closed`.
  Disposal tells the close for a disconnect still waiting on its server exactly once before it
  settles and fails any waiting router calls as a disconnection. A client facade reads this state
  from its transport (spec 15.15, debugging 9.7).
- **Breaking:** Routers, HTTP and WebSocket facades, and HTTP gateways validate router limits and
  the JWT payload floor during construction, before deriving transport bounds or checking later
  options. A refusal names the limit, the supplied value and its inclusive range. Payload,
  envelope and chunk limits top out at 1,073,741,823 bytes. Failure detail tops out at 16,777,215
  bytes. `windowBytes`, `maximumAnsweringCalls`, `maximumTransfers` and `maximumChunkRuns` top out
  at 2,147,483,647. The transfer budget tops out at 2⁵³ − 1 bytes. The same cap applies to the
  derived WebSocket server `maximumUnsentBytes`. A transport's message bound runs from
  `maximumEnvelopeBytes` to 1,073,741,823 bytes, with a minimum of 64 bytes for a standalone
  transport. The default HTTP server `maximumOutboxBytes` is twice its router's envelope limit. A
  metrics registry's `maximumProcedures` is a whole number from 1 to 2,147,483,647 (spec 12.2,
  15.3 and 15.12, debugging 7.4). Generated server wiring documents the HTTP outbox bound and the
  gateway's unsent bound.
- **Breaking:** In TypeScript, use `maximumMessageBytes` in place of `maxPayload` on WebSocket
  transports and facades. The old name is ignored: options that still hold it keep the default
  bound, and the compiler refuses it only where it is written in place. Bead passes the value as
  `maxPayload` on paths that use `ws`.
- **Breaking:** C# changes `RouterLimits.BufferedBytesBudget` to `long`. Rebuild assemblies that
  use the 0.18 property.
- beadc runs buf 1.76.0. `beadc breaking` holds an enum value's JSON name,
  `buf:ENUM_VALUE_SAME_JSON_NAME`, under `API`, and under `WIRE` where the category `HTTP` is held.
  A finding on an option stands at its `option` keyword, where protoc places it.
- **Breaking:** An HTTP/1 request with an empty host before the port receives an unmarked 400 at
  HTTP, WebSocket and gateway addresses. Over HTTP/2, an empty host before the port, an empty
  `:authority`, or a missing, empty or repeated `host` when `:authority` is absent reset the
  stream with `PROTOCOL_ERROR` before the `Expect` check. On C#, Kestrel can pass an empty
  `:authority` beside a nonempty `host` through as a request with that `host` alone (spec 15.12).
- **Breaking:** the TypeScript MQTT 5 adapter takes MQTT.js `^5.17.0`, its optional peer, where it
  took `^5.16.1`. MQTT.js 5.17 answers a packet it cannot read with a DISCONNECT of its own and
  destroys its stream; the adapter still ends its link with no DISCONNECT (spec 15.29).
- **Breaking:** MQTT 5 and AMQP 1.0 adapters require a token as their ID and an absolute broker
  URL with an authority. The URL uses `://` and omits backslashes. In the authority, an IPv6
  literal may be followed only by its port. An explicit port is a decimal number from 1 to 65,535.
  The constructors validate bounds and ID, URL, TLS, authentication and the cleartext-password
  rule in that order. In a TypeScript page, use `ws` or `wss` for MQTT 5 (spec 15.16).
- **Breaking:** a transport client's `pathname`, over HTTP and over a WebSocket, and an HTTP
  transport server's are written as the URL Standard's `pathname` setter writes them, on every
  side, but for `|`, which is written `%7C` as a Chromium page writes it (spec 15.40). The space
  and every other character of the path percent-encode set are percent-encoded as UTF-8, a
  trailing space among them. `?` and `#` are path data. Tabs and newlines are removed, `\` reads
  as `/`, dot segments are resolved, and a percent escape is kept as given. A server serves the
  path its `pathname` writes, so `/bead path` serves `/bead%20path`. A `pathname` whose path holds
  `%00` is refused: by a client at its connect, and by a server as it is built.
- **Breaking:** An HTTP or WebSocket connect checks disposal, timeout, port, host, path, WebSocket
  upgrade credential, client state and cancellation in that order. The port must be a whole number
  from 0 to 65,535. An invalid target leaves the client's state, security and reconnect target
  untouched. TypeScript throws `ProgrammerError` for an invalid port. C# throws
  `ArgumentOutOfRangeException`. A refused host gives the message
  `the host given is no host name a client dials` (spec 15.15).
- **Breaking:** each C# package's ID is qualified by its owner, as record 0008 has it: `Bead.Core`
  ships as `FrancisDesjardins.Bead.Core`, and so on for the eight. Assemblies and namespaces keep
  their names. An application renames its `PackageReference`s and its `nuget.config`'s pattern,
  `FrancisDesjardins.Bead.*`, which `beadc init` writes.
- A server or participant stop, and a group that reaches `maximumConnections`, release a name once
  even when two stops wait for the same unsubscribe. An operation on a lost link settles when the
  participant hears the loss. Late answers have no effect. A name released before its subscription
  settles is never reported as held. If an unsubscribe fails, the name remains held until a later
  release or the link ends. A stopped or full server can retry the release when it refuses an
  OPEN. A server stop hands the unsubscribe for a pending subscription to the adapter before
  sending its CLOSEs (spec 15.21, 15.34 and debugging 13.5). Over AMQP 1.0, an unsubscribe that
  interrupts a subscription fails that subscription. Loss of the link before settlement fails the
  unsubscribe too. A participant that stops before `up` lets its adapter end the link and its
  subscriptions. It suppresses a subscription failure caused by the adapter's stop (spec 15.21).
- A broker participant tells `up` once its inbox is held and its name subscription attempts
  settle. An attempt lost before `up` counts toward the reconnection limit and tells no second
  `down`. A takeover tells `taken-over` unless the participant is stopping. Each link event names
  that attempt's incarnation. A listener that joins during the attempt hears the held names just
  before `up`, in acknowledgement order. A server answers the OPENs it held after `up`, or refuses
  them with 503 if the server stops in the `up` callback. A connect waiting for the link fails
  immediately on takeover or when reconnection ends. On the TypeScript side, reconnection ending
  fails the connect with `ConnectError`, using the reported reason. A participant start during
  automatic relink shares the first start's outcome (spec 15.18, 15.21, debugging 13.5 and 13.8).
- A broker participant that links anew asks every name of its started servers' transports together
  once its broker holds its inbox, in the order the transports were made, and tells `up` once each
  has settled. The C# and Rust sides waited for each server in turn, and the TypeScript side asked
  them in the order the servers first started. On the C# and Rust sides the servers whose start is
  under way have their names asked together, before the others'. Once it tells
  `up` and its servers' transports have answered the OPENs they held, the participant resets each
  peer whose CLOSE its broker did not take as it stopped. The TypeScript side reset them before
  `up`, so a peer read that RESET before its new connection's ACCEPT (spec 15.21).
- The TypeScript and Rust MQTT 5 adapters limit in-flight QoS 1 publications to the broker's
  CONNACK Receive Maximum. Publications that wait keep their order (spec 15.27).
- A broker subscription fails if it exceeds the adapter's `connectTimeout`. MQTT 5 sends
  UNSUBSCRIBE at the deadline and ignores a late SUBACK for that subscription. AMQP 1.0 ends the
  ungranted name's session without giving its receiver credit. A refused or timed-out name fails a
  server's first start. On relink, the participant reports a started server's failed name and
  leaves it unheld. The next server start, the group's next return under `maximumConnections`, or
  the next link can retry it. Opening or ending a connection leaves it unheld (spec 15.21, 15.24,
  15.27, 15.30, 15.34 and 15.37).
- A broker participant reports a name not served as `the name <name> is not served: <reason>`, its
  adapter's reason alone. Every adapter words a subscription its broker refuses as
  `the broker of <id> refused the subscription to <topic>: <reason>`, and a subscription past its
  bound as `the subscription of <id> to <topic> had no SUBACK within <ms> ms, its connectTimeout`
  over MQTT 5 or `… was not held within <ms> ms, its connectTimeout` over AMQP 1.0.
- The `largestUnsentBytes` ceiling comes from the connection with the most unsent bytes. When
  connections tie, it uses the smallest ceiling among them. Rust reports ceilings for both
  `unsentBytes` and `largestUnsentBytes` (debugging 13.8).
- For a TypeScript deployment using a system llhttp build, the HTTP parser determines how it
  handles trailing whitespace in `Transfer-Encoding: chunked`.
- **Breaking:** Over HTTP/1.1 and HTTP/2, a Bead HTTP server or gateway answers 417 when `Expect`
  contains anything other than `100-continue` alone. It applies this check after HTTP framing
  checks and before judging the host. An empty `Expect` is treated as absent. HTTP/1.0 ignores
  `Expect` (spec 15.12, transcoding 10.1).
- At a TypeScript WebSocket address, Bead ignores `Expect` and applies the upgrade checks directly
  (spec 15.2).
- **Breaking:** A TypeScript HTTP transport or gateway built with `createServer` passes the
  `Expect` header through to application routes. With `100-continue`, the first body read sends
  the pending head or one 100 response if the application has yet to send a head.
- Over HTTP/2, the TypeScript side resets `NO_ERROR` the stream of an answer written before its
  request's body ended, read or not, and keeps its session (spec 15.12).
- **Breaking:** every client holds the host it reads to a host name (spec 13.4): an IPv6 address,
  or labels of letters, digits, `-` and `_`, each 1 to 63 octets with no `-` at either end, in at
  most 253 octets besides a final dot, a label in `xn--` holding Punycode that decodes to a valid
  label. A transport client refuses any other host before anything of its connect moves, in a
  host's words. A broker adapter and an HTTP caller refuse it as they are built, in their URL's
  words. The TypeScript and Rust sides dialed hosts .NET's `Uri` refuses, `a!b.localhost`,
  `a*b.localhost` and `a..localhost` among them. Every side dialed `-a.localhost` and a label
  past 63 octets, which rustls and .NET on Linux cannot name under TLS, and the TypeScript side
  dialed `xn--a.localhost`.
- The playground mascot keeps one face from scene to scene: the bar's mark shows it while a scene
  is read and changes it only to show a call's end or to play its eclipse.
- The documents are brought to 0.19.0: the records, their index and the READMEs state what 0.19.0
  carries as what holds, and the index keeps ahead what this release leaves.
- The guides for teams take 0.19.0's image, tarball and packages, and quote what its beadc prints,
  spec 0.22.0 among it. Their scenario is built and run again against them.
- **Breaking:** a service server or a service client whose list holds two procedures at one address,
  a service id and a procedure id, is refused as it is built, on every side, before a hook or a
  window is judged: `wave is at 9/1, where the service holds greet already`. The TypeScript and Rust
  sides built such a list, but for a client side of two that notify under two names. A call of the
  second, a client's request or a server's command, was answered by the first's resolver, and a
  service server given a resolver of each failed at the second or at its `offer`. Three lists that
  worked on those two sides are refused too. A request and a command at one address now take two
  service servers and two client sides. One descriptor given twice is to be given once. A procedure
  described twice, with other codecs or at another revision, is described once a list: a second
  client side over the same client takes a request's other description, and a procedure that notifies
  keeps one description a client. The C# side refused all of these already; its sentence now names
  the procedure held, and its exception's `ParamName` is `procedures`, the constructors' parameter.
  The refusal reads one list: two client sides' requests are not compared, nor two service servers'
  commands. A service beadc generates never holds two procedures at one address.
- The Rust test kit's scripted MQTT broker, `bead::testing`'s `MqttScript`, ends its side once it
  reads its client's end, as Mosquitto does; `MqttScriptOptions::is_half_open` keeps that side open.

### Fixed

- The Rust HTTP/JSON gateway writes the first subscription failure after its result, even if
  another failure arrives while the first is waiting to be written.
- The Rust HTTP and WebSocket clients refuse a host that `http::Uri` cannot hold before judging
  the path, in the host's words and with no cause (spec 15.15).
- The C# HTTP client accepts a handler's equivalent normalized request URI as the same target when
  checking whether the handler followed a redirect.
- At the end of the playground mascot's eclipse, the arc fills from the first bead to the last as
  the three beads return.
- With reduced motion, the playground mascot can play its eclipse again as soon as the corona
  disappears.
- Every transport client judges a signal that has already ended before its connect stores a target
  or a security reading (spec 15.15). A client never connected still refuses `reconnect` as never
  connected, with its security unchanged, on every side.
- The TypeScript HTTP/JSON gateway refuses, as it is built, a `minimumBodyBytesPerSecond` or a
  `minimumSendBytesPerSecond` that is not a whole number from 0, as the C# side does. Given beside no
  `policy`, it took -1, 1.5 and `NaN`.
- On the C# and TypeScript sides, an HTTP client refuses, as it is built, a `maximumBodyBytes` that
  is not a whole number above 0, as the Rust side does. Both took 0, and the TypeScript side `NaN`.
  The TypeScript HTTP server refuses a count past 2⁵³ − 1, as its WebSocket server does.
- On the TypeScript side, a call whose signal ends right before its router's dispose counts
  `cancelled`, the outcome it fails with (debugging 9.6). It counted `closed`.
- On the Rust side, a call whose signal ends after its router's dispose fails as disposed and counts
  `closed`, as on the TypeScript side (spec 9.1, debugging 9.6). It failed as cancelled when the
  signal ended before the dispose's turn.
- On the TypeScript side, an MQTT adapter's start over a WebSocket fails in words that name its
  upgrade's refusal: a status other than 101, another accept key, or an extension it did not offer.
- The TypeScript MQTT 5 WebSocket adapter percent-encodes `[` and `]` in the upgrade path and query.
- On the C# side, a broker participant that links anew no longer fails that attempt when a started
  server's stop begins as its broker refuses one of that server's names. The refusal fails nothing
  and is reported nowhere, as on the TypeScript and Rust sides (spec 15.21).
- An MQTT 5 link's Client Identifier is its participant's id whatever its URL's query
  names: the TypeScript side took a `clientId` from it. Every side's CONNECT leaves out its
  Session Expiry Interval, Topic Alias Maximum and Will Delay Interval, each 0 by its absence. The
  TypeScript side starts a WebSocket link to an IPv6 literal, and the Rust side takes a URL with a
  space or a tab at either end, as the URL Standard does.
- On the C# side, a client transport's dispose lets go of what it holds even when cancelling its
  reconnection throws. The dispose still fails with that throw (spec 15.15).
- On the C# side, the dispose of a client or of a client transport cancels its reconnection
  before it returns. A dispose made by a listener of `reconnect` could let an attempt start after
  it (spec 15.15).
- The C# HTTP client lets a disconnect's pending DELETE finish within its own deadline when the
  transport is disposed (spec 15.15).
- The TypeScript WebSocket and C# HTTP client transports tell a quick disconnect's close during
  that disconnect, before a subsequent disposal settles.
- The C# transport closes its connection in stages behind a preflight whose request declares a
  body (spec 15.12).
- The C# side subscribes again, at its next link, a name its broker granted on a link lost before
  `up`. It reported the name held and served no OPEN to it (spec 15.21).
- A reconnection that a participant's stop ends is reported before that stop tells `stopped` on
  every side (spec 15.21, debugging 13.5).
- The C# side reads a host with a label in `xn--` in lower case, as UTS #46 maps it. It judged
  `XN--LS8H.LOCALHOST` off the loopback and dialed it on the loopback.
- The C# clients refuse a host .NET's `Uri` cannot hold, `a..localhost`, in the host's words before
  anything moves. The WebSocket client threw a `UriFormatException` and ended `Closed`, judged
  secure.
- A broker participant stops an adapter it has already started when its link attempt fails. The
  next attempt can start a fresh link. On C# and Rust, this includes a refused subscription during
  a server's first start over a new participant link (spec 15.21).
- On the C# side over AMQP 1.0, the adapter tells its link lost before it fails a name's pending
  subscription, whether its broker's CLOSE names an error or none. A server's start failed in the
  words of a refusal its broker never gave (spec 15.21, 15.24, 15.34).
- On the TypeScript side over MQTT 5, a keep-alive loss is told before the calls it fails. A pending
  subscription failed in the words of a refusal its broker never gave, and a pending publication was
  reported refused with PUBACK 0x00 (spec 15.21, 15.24).
- On the TypeScript side over MQTT 5, a request awaiting its answer keeps its Packet Identifier
  until that answer comes or the link ends, and a request that finds none free fails. MQTT.js gave
  the identifier again 65,535 requests later (spec 15.27).
- Over AMQP 1.0, each session counts against its broker's channel-max until that broker's END comes,
  and none begins past it. A name, or a sending session, whose channel an ended session still
  holds waits for it, within `connectTimeout`. On the TypeScript side a server restarted with many
  names lost its participant's link, and a link under a channel-max of 3 did not start. On the C#
  side such a name was refused, and a link that its broker's channel-max leaves under four
  sessions now fails its start: it linked, and its stop could not ask its inbox's deletion (spec
  15.33, 15.34).
- Over AMQP 1.0, a link whose next sending session has no sender attached within `connectTimeout` is
  lost, and its participant links anew. Where a broker gave no answer to that session's BEGIN or
  ATTACH, the link stayed up with nothing sent and nothing reported (spec 15.34).
- On the C# side over AMQP 1.0, the session of a sender its broker detached is ended. It held its
  channel until its link ended, so that enough publications to a missing exchange, at most once,
  left no session to publish on (spec 15.33).
- A server's start that fails over a broker lets go of the names it was granted. On every side the
  server kept them and refused their OPENs 503 beside the members that serve, and on the
  TypeScript side each new link asked for them again (spec 15.21).
- On the C# and Rust sides, a server's start that links its participant fails at its own name's
  refusal, whatever another server's name still awaits. On the Rust side a start also fails at its
  first refusal, where it waited for the names before it (spec 15.21).
- On the TypeScript side, a stopping participant served in a full group no longer asks its broker
  for its name again as its connections close. An OPEN placed there was refused, or timed out
  (spec 15.21).
- Every transport client judges its timeout before its target. The C# clients in memory and over a
  broker and the Rust client over a broker read their target first (spec 15.15).
- On the C# and Rust sides, the `departures` gauge counts the peers whose departure its broker
  holds, as its documentation says; it counted those asked (debugging 13.8).
- The C# and Rust clients word a send refused while open as TypeScript does: the transport client
  lost its connection, not open.
- On C#, a broker link lost during subscription replay fails before the participant can tell `up`
  or accept a held OPEN. A loss that ends a pending server start tells `down` before settling that
  start (spec 15.21 and 15.24). A link lost during replay reports no name as refused on that link.
- C# writes numbers in refusals and failure details using the same form in every culture. This
  includes limits, durations, counts, call numbers and codes.
- A connect made as a broker participant's link goes down, from its client's `close` listener say,
  waits for that participant's next link. On the TypeScript side it failed at once with `the link of
  ada is not up`. Over a participant that doesn't reconnect by itself, it waited on a link nothing
  started until its timeout, on the C# side and, as threads fell, on the Rust side (spec 15.21).
- On the Rust side, an HTTP server and the HTTP/JSON gateway write an answer whole before they close
  its connection over HTTP/1.1. Where the request's body was still to come and the socket could not
  take the answer at once, a 417 among them, its client read part of it, or nothing. A server that
  stops also lets the last answer of an idle connection go whole (spec 15.12; RFC 9112 §9.6).
- The spec names 12.2's three rules in its check order, and the JWT floor's condition names a
  key set given alone. 15.21 says a participant that links anew after a loss holds its inbox and
  asks its names again before anything goes, and cites MQTT 5.0's and AMQP 1.0's end of a session
  beside the close. 15.40 writes a lone surrogate as U+FFFD first, and gives `|` its reason: a
  Chromium page writes it `%7C`. No side changes.
- An MQTT 5 link over a WebSocket now closes as RFC 6455 asks, on every side. It sends one close of
  1000 at every end it makes, after its DISCONNECT at its stop, and answers a close its broker sends
  with the same code and reason. That close loses the link as it is read. The connection then awaits
  its broker's close and the end of TCP for at most 5 seconds, and only the stop waits for it. The
  frame under way goes whole before that close, within the same 5 seconds, and from the link's loss
  no other packet is started, so a packet never begun fails with the link. The C# side sent no close
  and answered none, nor any while a frame waited on its socket, the TypeScript side in Node sent
  none when a link failed, and the Rust side answered with a close of no body, waited for nothing,
  and reset where a publication at most once was given up, or where its broker ended the connection
  with no close, which lost what its broker had not read.
- An MQTT 5 adapter's stop waits, within its first `connectTimeout`, for the settle of each message
  it handed on, and sends each PUBACK before its DISCONNECT, on every side. The Rust side sent no
  PUBACK for a message read with the stop's last UNSUBACK. The C# side could drop a message read
  before that UNSUBACK, or write a PUBACK after its DISCONNECT. A message settled after the
  DISCONNECT is asked stays counted as unsettled until the link ends, and `isLinked` reads false
  from the stop's call on the C# and Rust sides too. A message left unsettled at the TypeScript stop
  no longer holds its reads until its DISCONNECT's `connectTimeout`, and a link lost before a stop's
  DISCONNECT is written ends that stop at once, a write its broker does not read under way or not,
  where each side could wait out its bound; the C# side still waits where a ping came first over a
  WebSocket. The TypeScript side also tells its link down as its broker ends the connection behind
  such a write, where it waited for its Keep Alive. A stop asked again while one is under way
  settles with it on every side, a C# dispose too: the C# side cut the first one short, no
  DISCONNECT sent, and the TypeScript side settled the second at once. The TypeScript side refuses a
  start until its stop settles, as the others do. The C# side's Keep Alive no longer ends a stop
  that asked its DISCONNECT, where its broker's Server Keep Alive is the shorter.
- An MQTT 5 stop over TCP ends its writing once its DISCONNECT is written and reads on to its
  broker's end, handing nothing on, for at most 5 seconds and within its DISCONNECT's
  `connectTimeout`, on every side. A close that left bytes unread was a reset, which could drop the
  stop's last publications and its DISCONNECT, so its broker published its will. The C# and Rust
  stops closed at once. The TypeScript stop waited up to its `connectTimeout`, and stopped reading
  where its broker sent a publication at least once after its DISCONNECT. The Rust side no longer
  resets such a link lost on its Keep Alive, on a packet it cannot read or on its broker's end,
  writes nothing it queued once its link is lost, and lets go at once of a connection its broker
  does not read. The TypeScript side turns Nagle's algorithm off on its link's socket, as the others
  do. A C# publication cut short by its link's loss fails with that loss's `IOException`, once the
  down is told, where a failed write threw MQTTnet's own exception. A C# link whose write failed,
  with nothing it reads telling its end, is lost after one `ConnectTimeout`, where it stayed up.
- The C# MQTT 5 adapter leaves its socket buffers and its linger to the system. At MQTTnet's 8 KiB,
  a link over TCP carried about 1.4 MB/s over the loopback on Linux.
- On Windows, the Rust side's MQTT 5 link keeps no second handle on its socket. A process started as
  the link connected could inherit that handle, and the connection then stayed open until the
  process exited.
- A one-file Node bundle that holds MQTT.js links over `ws` and `wss` with no package beside it: the
  TypeScript side holds its close on the socket MQTT.js makes, and loads no `ws` of its own.
- A client leaves a host's final dot out of its TLS server name over every dialer it owns, and
  checks its server's certificate against that name (spec 13.4, 15.39; RFC 6066 §3). `localhost.`
  is named `localhost` there, while its dial, its judgement and its request's `Host` keep the dot.
  C# on Linux sent `localhost.`, and so did, in Node, the HTTP client's `tls`, a `ws` given and the
  MQTT 5 and AMQP 1.0 adapters. The C# side's handlers lay such a host's TLS in their connect
  callback; through the platform's proxy on Linux, the platform lays it and keeps the dot, a row of
  `docs/support.md`. In Node, the default WebSocket client, the HTTP client without `tls` and the caller
  still send `localhost.` through Node's global `fetch` and `WebSocket`, two rows of
  `docs/support.md`. The AMQP 1.0 adapters send the name without the dot as their SASL init's
  `hostname`, under PLAIN and EXTERNAL and in the clear too (spec 15.33); the C# side sent none
  under EXTERNAL.
- On the TypeScript side, the default WebSocket client in Node opens `wss` to the loopback behind a
  server that prefers HTTP/2 and upgrades over HTTP/1.1, as `node:http2`'s secure server with
  `allowHTTP1` does. Its connect failed with `1006`, at `localhost` and at an IP address alike.
- On the TypeScript side, a server's address and a `trustedProxies` entry may be an IPv6 address
  such as `::ffff:a`, which is not IPv4-mapped, as on the C# and Rust sides. They were refused as
  IPv4-mapped.
- The C# HTTP server and gateway answer a `Host` whose brackets hold no IPv6 address, `[abcd]`
  among them, 400 unmarked and close its connection, whatever their hosts, and reset its stream
  over HTTP/2 (spec 15.12). They answered it 403 `host-refused`, or served it under `Hosts` `*`.
- The C# side no longer reads an IPv6 address whose IPv4 tail has a leading zero, `::1.2.3.04`, as
  RFC 3986 asks: in a `Host`, a server's address, a `TrustedProxies` entry and an
  `X-Forwarded-For` entry.
- The Rust servers and gateway answer 400 unmarked a request whose target is in none of the forms
  of RFC 9112 §3.2, `x:y` and `localhost:80` among them. The WebSocket server upgraded it, and the
  HTTP server and the gateway answered it 404 `path-unknown`.
- The Rust HTTP server and gateway reset over HTTP/2 the stream of a request whose `:scheme` is
  empty beside its `:authority`, `PROTOCOL_ERROR`, as RFC 9113 §8.1.1 asks. They served it.
- On the Rust side, a service's procedures of one name at two addresses are kept apart where its
  router counts nothing. A command's requester called the other command of its name, and
  `procedures_without_resolver` left out a procedure once the other of its name had its resolver. `on`
  refused the second resolver as registered already, and takes it now. A router given a metrics
  registry refuses the second procedure (debugging 7.3): a client side as it is built, a service
  server at its `offer`.
- On the C# side, a client side takes two procedures of one name that notify, at two addresses, where
  its client counts nothing. It refused them as a duplicate key.

### Security

- Broker adapters redact the URL in constructor errors on every side. C# and Rust omit user
  information, query and fragment when formatting adapter options.
- `semver` 7.8.6 in the TypeScript side and beadc, and 6.3.2 with 7.8.6 in their fuzz harnesses,
  past advisory GHSA-rfgr-cjwv-66j6.
- TypeScript HTTP and WebSocket clients parse a connect host before updating state or dialing.
  They use the parsed host for security checks, dialing and request authority. Page clients reject
  a host if the browser renders it with a space or percent escape. C# rejects non-ASCII hosts when
  its globalization mode cannot apply UTS #46.
- The Rust gateway caller, `HttpCaller`, refuses as it is built a URL whose port is no whole number
  from 0 to 65,535, or whose IP literal is followed by text that is no port (transcoding 12.2). It
  took `https://api.example:84430` and called port 443 of that host, the caller's credential with
  it. The C# caller refuses `http://[::1]80` and `http://[::1]x`, which it called on port 80.

## [0.18.3] - 2026-12-14

### Added

- Every failure `spec/conversations.json`, `spec/transports.json` and `spec/metrics.json`
  expect gives its detail, which every side writes (spec 7.6). The schema requires that detail. A
  relay is seen carrying a destination's detail unchanged.

- `spec/conversations.json` sends `register`'s `timeout` and `login`'s `connectionTimeout` every
  value it refuses `sessionTimeout`, `null`, `"1000"` and `true` among them, and holds a
  `connectionTimeout` rounded once until the connection closes.
- `spec/transcoding.json` reads 32-bit integer strings whose exponent is 2³², past 2⁴⁰ or past 2⁶³
  as past their range, one of 0 whose exponent is past 2⁶³ as 0, and one whose exponent is under
  −2⁶³ as no integer.

### Changed

- `tools/ci-scope.mjs` gives the fuzz harnesses rules of their own: a change to a harness of beadc
  or of the TypeScript side runs that side's job, and their Yarn files the commits job alone.
  `--explain <path>…` names each path's jobs and its rule's reason, and `--paths` each changed
  path and the jobs it reaches.
- The spec moves to 0.21.0 (`spec-v0.21.0`), the debugging companion, `spec/debugging.md`, to
  0.13.0 (`debugging-v0.13.0`), and the transcoding's companion, `spec/transcoding.md`, to 0.11.0
  (`transcoding-v0.11.0`).

- The gateway exchanges of a procedure that needs a session expect its failure's detail.

- `requireSession` and `shareLegBSession`, and a client's admission of a command that
  requires a session, refuse with the detail `the call runs in no session` on every side. A
  subscription that its connection's session ends is answered `its connection's session ended`.
- Section 14.6 says that a relay's refusal before leg B is tried names its
  destination and why in its detail.

- `tools/check-examples.mjs` holds every example's Rust formatter copy and lint tables to the
  Rust side's, including each lint's level and priority, with its own lints held to the tool's
  `RUST_OWN_LINTS`.
- CI's commits job also scans the Rust side under Semgrep's community rules for Rust.
- `slow`'s refusals of 0 and of a missing number are a conversation of their own, citing 9.0 and
  9.5. The conversation citing 1.4 holds 1.4's refusals alone.
- On a release, `tools/check-versions.mjs` and `tools/release.mjs prepare` hold a document to its
  minor at least when one of its conformance files holds what its last release's schemas refuse,
  judged by `spec/check.py --refused-by` through `--python`. CI's commits job installs the spec's
  Python requirements for it (decision 0008).
- `tools/check-plan-words.mjs` also refuses a plan's line or box and a round's proofs, `verify/`
  and `verified.md`. The records that named one no longer do, and decision 0047 states the pass
  over every member's name ahead. `docs/maintaining.md` lists the gate.
- Spec 12.5 has a sender start each chunk where the payload's bytes in its opening end, or a whole
  number of full chunks past that, and 12.6.4 refuses `CHUNK_INVALID` a chunk off those places once
  it is clear of every byte received: "a chunk from 45 is off its transfer's chunks, which start at
  44 and every 48 bytes after". Every side placed such a chunk, and its transfer could then never
  be whole: a request's transfer ended `TRANSFER_STALLED` after `transferInactivityTimeout`, the
  call that awaited a result timed out after as long, or either ended `CHUNK_INVALID` at the chunk
  aimed at the gap. Two conversations play it, a request's and a result's.
- The documents are brought to 0.18.3: the records, the matrix and the READMEs state what 0.18.3
  carries as what holds, and the index states as ahead what this release's rounds leave.
- The guides for teams take 0.18.3's image, tarball and packages, and quote what its beadc prints,
  spec 0.21.0 among it. Their scenario is built and run again against them.

### Fixed

- The TypeScript and Rust sides answer a subscription that a credential's session ends with
  the detail `its credential's session ended`, as the C# side does. They sent none.
- The C# side's broker player compares a parcel's failure detail, as its HTTP and
  WebSocket players do.

- The support matrix says where the C# gateway's reader parts from the TypeScript and Rust ones on
  a body of two faults: a number past a double, a name given twice or a surrogate alone followed
  at once by a fault of the grammar is `not JSON` there. It said the readers parted only on a
  surrogate alone.
- `make_conversations.py` takes the durations from `make_durations.py`'s module, so one
  regeneration in any order writes `conversations.json` for a new duration input. `spec/check.py`
  holds the escaped name's payload to its one conversation, reads a `content-length` of any digits
  without `int()`, and counts a body's octets as digit pairs. Every reader of a conformance file's
  bytes, in the tests, the builder's tests, the protovalidate differential and the benches, reads
  digit pairs with spaces and bars aside.
- The Rust project `beadc init` writes, hello's Rust server and client, and the Rust interop
  server give their tokio workers a 16 MiB stack, as the Rust side's README asks. A debug build
  then reads a typed `proto` message nested 100 deep. On tokio's default 2 MiB, the spec's own
  `Edges` body nested 100 deep ended a debug interop server.
- The Rust gateway refuses a 32-bit integer string whose exponent is 2³² or more,
  `{"anInt32":"1e4294967296"}` say, with "an int32 past its range", as the TypeScript and C#
  gateways do. It answered "an int32 that is no integer".
- Spec 15.12 sends to the support matrix a platform that answers a head, or closes an idle socket,
  before its time as well as more than 2 seconds past it. Kestrel does so on a kept connection once
  its heartbeat is held over a second. The transports' conformance comment and the matrix's rows "A
  request's head held to `headersTimeout`, …" and "An idle socket's close" say the same, and so do
  the C# servers' `HeadersTimeout` docs, the WebSocket server's naming a kept socket gone idle
  beside one silent from its open.
- Spec 13.4.2 writes the draft's and RFC 6761's sections with §, the draft's in its link, and says
  that the draft's §5.1 allows a `localhost` name judged by the name alone only where the
  environment is known to keep it on the loopback.
- Spec 12.2 says that 1,024 bytes, the least chunk and envelope of a side that takes or presents a
  `JWT`, is past the 1,021 that a header of 1,020 bytes and an opening's byte of payload need,
  where it gave 1,024 as the need. The C# `CredentialResolver.AssertLimits` doc says the same.
- The debugging companion's 8.1 cites OpenTelemetry's RPC metrics at 1.45.0, where they are
  Stable, and says that its two histograms take them. It called them a Release Candidate and gave
  all nine families to them. It names each place the histograms part from them: A66's buckets,
  which the conventions give gRPC; no `rpc.system.name`; `rpc.method` as `service` and
  `procedure`; no `error.type` or `rpc.status_code`. 8.4 says that a failure's `code` holds what
  `rpc.status_code` and `error.type` hold, where it called `code` `error.type`. Decision 0013 says
  the same.
- The debugging companion's 8.1 says that a subscription dropped counts once at each of its ends,
  with no label for the end, and that one registry given to both ends writes 2 for it. It said
  every notification family parted by role.
- The TypeScript and Rust participants trace a parcel whose kind byte is 0x00 with `kind` `0x00`,
  as the C# side does. They wrote `parcel`, which reads as no kind's name.
- The support matrix states that a `Transfer-Encoding: chunked` with trailing space and tab is
  taken by the TypeScript side from llhttp 9.5.0 (Node 24.24.0 and 26.15.0), as by the C# and Rust
  sides, and refused below it. Its test follows the platform's llhttp.

### Security

- `tar` 8 everywhere `tar` comes in. `node-gyp` 13.2 takes it in the site and in the fuzz
  harnesses of beadc and the TypeScript side, where Jazzer.js's `cmake-js` resolves to 9. The
  advisories against `tar` 7 are fixed in 8 alone, and CI's advisory scan keeps no exception.
  Jazzer.js asks for `cmake-js` 8 but comes prebuilt, so `cmake-js` never runs there.
- The Rust side takes serde 1.0.230 and ecdsa 0.17.1 in place of their yanked versions;
  `cargo deny` keeps no exception.

## [0.18.2] - 2026-12-10

### Added

- `tools/flow.mjs finish --local` finishes a feature branch without GitHub. It merges `develop`
  into the branch in its worktree, checks what the branch changes with
  `tools/ci-scope.mjs --run`, merges it into `develop` with `--no-ff`, and deletes its worktree and
  local branch. It pushes nothing.
- `tools/check-plan-words.mjs` refuses, in CI's `commits` job, a Markdown file under `docs/` or
  `spec/` that points at what git does not keep: a clone's plan, its items, its scratch folders
  or an agent's queue. The records that did no longer do (decision 0009).
- On a release or hotfix branch, and on a pull request into `main`, `tools/check-versions.mjs`
  refuses a guide under `docs/guides/`, or the root README's Install, that pins a version other
  than the release's: the image's tag, the release's folder and files, the tag cloned or
  downloaded, the `beadc` that wrote a file. Each refusal names its file and line.
  `tools/release.mjs prepare` lists the guides among what the release owes before the finish.
- `spec/transcoding.json` plays a message nested 100 deep through a gateway, on every side. The
  Rust side's README says that a typed `proto` read recurses on its caller's stack, that a stack
  too small for the message ends the process, and how an application sizes that stack for each
  kind of tokio runtime. The support matrix gives the stack a level for two messages, in a
  debug and a release build.
- Spec 15.12 states how a server answers `Expect: 100-continue` over HTTP/1.1 and HTTP/2: every
  gate judges the request before its body, a refusal goes with no 100 before it, and an admitted
  request gets 100 as its body's first byte is awaited, unless it declares no body. An HTTP/1.0
  request's `Expect` is ignored. Transcoding 10.1 step 10 sends that 100 at a gateway.
- A step of `spec/transports.json` and `spec/transcoding.json` can send the rest of a body on the
  socket of the exchange it names, and an exchange can expect a 100 before its answer.
- `spec/vectors.json` pins the refusal of a header with a `CREDENTIAL` block that runs past its
  message: "a 0x10 header of 20 bytes runs past its message of 16", citing 5.2.
- Each refusal of a failure's record in `spec/vectors.json`'s `failureRefusals` gives its detail,
  citing 7.2. A side writes those words (spec 7.6). The schema requires that detail, never empty.
- Decision 0061 states how each release attaches its libraries to its GitHub Release. The
  TypeScript tarball and the eight C# packages are summed and attested by `packages.yml`, and
  Rust is taken by its tag. It names what is ahead: reproducible packs, a Release attached once
  from a checked draft, and a check by the tag's commit and cosign.

### Changed

- The spec moves to 0.20.0 (`spec-v0.20.0`), and the transcoding's companion, `spec/transcoding.md`,
  to 0.10.0 (`transcoding-v0.10.0`); `spec/debugging.md` stays 0.12.0.
- Spec 15.12 sends a platform that answers a head, or closes an idle socket, later than its 2
  seconds to a row of the support matrix. The transports' conformance file says why its
  real-clock `headersTimeout` cases take 900 to 5,000 ms.
- The C# twin of a head's 408 holds it past its time and within the conformance cases' 5
  seconds, and its title says it comes on Kestrel's heartbeat.
- On the TypeScript side, the twin of a head's 408 holds it past its time, and the twin of a
  kept-alive socket's idle close holds the close within spec 15.12's 2 seconds of its answer,
  in clear and under TLS.
- On the Rust side, the twin of a head's 408 holds it past its time, and the twin of a
  kept-alive socket's idle close holds the close within spec 15.12's 2 seconds of its answer,
  in clear and under TLS.
- A transfer's total of 2⁵³ or more is refused with "a transfer's total is below 2⁵³", section
  1.2's name, on every side and in `spec/vectors.json`.
- `spec/vectors.json`'s header refusal "a JWT running past the message" is named "a JWT running
  past the header's length and the message", for the two lengths it runs past.
- A failure's record refused for its flags names the flag in two digits, "a failure's record
  carries no flag 0x02", as every other detail writes a byte. A code of 0 is refused with "a
  failure's code is never 0", in section 7.2's words. A record under 4 bytes is refused with the
  count it has: "a failure's record is 4 bytes at least, not 3". This holds on every side.
- The documents are brought to 0.18.2: the records, the spec's lists of decisions and the
  READMEs state what 0.18.2 carries as what holds, and the index states as ahead what the
  records' rounds leave. Decision 0036 keeps the in-memory transport under a new name. Decision
  0062 takes its second decision: a server that takes several transports through one, and a
  list's refusals judged rule by rule.
- The guides for teams take 0.18.2's image, tarball and packages, and quote what its beadc prints,
  spec 0.20.0 among it. Their scenario is built and run again against them.

### Removed

- The page beadproto.dev serves has no mascot: none beside its text on a desktop, and on a phone
  the bar's mark stays plain from section to section. The demo and the DevTools panel keep theirs.
- The root README and the TypeScript side's README no longer offer an install by the release's
  URL, which checked neither the sum nor the attestation. The tarball installs by path, once
  checked.

### Fixed

- Every side refuses a header whose length runs past its message as a check of its own. The detail
  reads as it did with a `CREDENTIAL` block: "a 0x10 header of 12 bytes runs past its message of
  10". Without that block, it named the length check, which holds ("is 12 bytes, not 12 of 10").
  `spec/vectors.json` pins those words for its two run-past vectors, citing 5.2.
- The C# AMQP adapter reports its start's connect timeout when its connection ends after that
  deadline and before its start resumes.
- Spec 9.2 step 3 quotes RFC 9113 §10.5 for the close that follows a run of refusals, where its
  `MAY` read as a key word of Bead's own. The three router comments quote the same words.
- The C# side answers when twice `MaximumAnsweringCalls`, or twice an HTTP server's
  `MaximumWaitingExchanges`, passes 2³¹ − 1. A router refused every request there with
  `CAPACITY_EXCEEDED`, naming a negative bound, and an HTTP server answered every exchange 429.
- The TypeScript HTTP transport and gateway judge an `Expect: 100-continue` request's head before
  sending 100, send none to a request that declares no body, and over HTTP/2 take `100-continue`
  in any case, where they answered 417 (spec 15.12). On a server either builds, a request the
  application keeps for a route of its own no longer gets Node's 100: the route writes it with
  `response.writeContinue()` before it reads the body.
- The support matrix, decision 0033 and the C# servers' `HeadersTimeout` docs say that Kestrel
  answers a head, and closes an idle HTTP/1.1 socket, on its heartbeat: up to 2 seconds past its
  time, and later as the heartbeat runs late, which passes spec 15.12's 2 seconds in ordinary
  runs. They said 1 to 2 seconds.
- The interop service's `slow` holds its milliseconds as `login` and `register` hold theirs
  (spec 1.4), refuses 0, and answers the milliseconds it held. `bytes` takes a whole length from
  0 to 16,777,214. Any other value fails with `PROCEDURE_FAILED` on every side, where the sides
  answered at once, waited weeks, or answered an empty string. The C# and Rust interop servers
  read `login`'s and `register`'s timeouts as given, and the Rust one rounds them once.
- On the TypeScript side, a broker or Web Worker client transport disposed after its server's
  answer and before its connect ends no longer opens. The connect fails as disposed and lets go
  of what it drew: a RESET of its broker pair, `bead-close` on its port (spec 15.15).
- `tools/flow.mjs finish` waits through a server error of GitHub's API, ten polls in a row at
  most, where a passing 502 stopped it before its deletions.
- The root README's and the getting-started guide's NuGet configuration take every `Bead.*`
  package from the release's folder alone, by a package source mapping, as `beadc init`'s does.
  With nuget.org beside that folder and no mapping, a `Bead.*` version the folder lacked could
  restore from nuget.org. Under the mapping, a `Bead.*` package the folder lacks fails restore with
  NU1101 and a version above the folder's with NU1102. A version below it resolves to the folder's
  with the warning NU1603, an error under `TreatWarningsAsErrors`.
- The real-time recipes cite spec 15.3 for the heartbeat, where they cited 15.2.
- `beadc init`'s `BEADC-TODO.md` says what its check shows: the release's sums show a download
  whole, not who made it, and the root README's check shows who made it. The TODO said it
  followed that check while it ran the sums alone.
- On a desktop, a block of code in one of the page's folds ends inside the fold's border, where it
  ran 13 px past it.
- A diagram of the page wider than its box opens on its first node. On a phone, the drawing of
  the way to each language's code opened on an empty corner, its first node out of view.

## [0.18.1] - 2026-12-07

### Fixed

- The guides under `docs/guides/` take the runtimes from the release's GitHub Release (the
  TypeScript tarball and the C# packages, checked by their sums and provenance) and the Rust crates
  by its Git tag, as the root README's Install says, where they took them from a clone at 0.17.0.
  They print a failure's detail escaped (spec 7.7).
- The root README's C# install adds the release's folder as a relative feed in `nuget.config`, the
  file `dotnet new nugetconfig` writes, where it named `NuGet.Config` and an absolute path.
- The TypeScript side's README gives a peer gone without a word as dropped within four heartbeats
  at most, as spec 15.3 bounds it, where it said two.
- The page beadproto.dev serves, in English and in French, says that `beadc init`'s `Echo` answers
  and that only a resolver not yet written fails. It gives a CANCEL's five cases, says what the two
  unknown-procedure failures cover, and lists the core in a page as ahead on the C# and Rust sides.
  Its figures count the conformance files' identities, clocks and debugging.

## [0.18.0] - 2026-12-07

### Added

- Every refusal at step 7 in `spec/vectors.json`'s `headerRefusals` gives its detail, citing 5.2,
  except the two whose header runs past its message without a `CREDENTIAL` block. The details
  pinned here are for a call id, a destination or a procedure of 0, a flag its kind does not
  take, a value of 2⁵³ or more, and a header length that is not its blocks'. A side writes those
  words (spec 7.6). The generator stops on any other step-7 refusal that has no detail.
- Bead has a mascot: its mark, the Moon's disc and three of Baily's beads, with a face engraved in
  the beads' colour. On the page, it stands still beside the text, its face following the section
  read, and a click plays an eclipse; where the page leaves no room, the bar's own mark takes the
  face, and its link to the top plays the eclipse. The demo's mascot shows each call's end, and the
  DevTools panel's waits, listening, until a client announces itself. One module, `implementations/typescript/skin/mascot.js`, serves all three.
- Each GitHub Release carries the TypeScript tarball and the eight C# packages, with SHA-256
  sums and build-provenance attestations. Rust libraries are consumed by Git tag.
- `beadc init` writes a contract, or one service that compiles, starts and answers: its language,
  its server, its client or both over WebSocket, HTTP, MQTT 5 or AMQP 1.0, a gateway beside its
  server, its resolvers in one file or a file each, each failing until it is written, and its
  contract its own or a folder under it at a version `beadc.yaml` names. A service of both sides
  calls its own server until its client is pointed elsewhere, which `BEADC-TODO.md` says. `beadc generate` writes
  the wiring the choices give, `createWiring`, and each service's record of resolvers, whose every
  member the compiler requires. The wiring takes the server's options as `server`, less their
  clock on the TypeScript side; each transport's bounds and the gateway's limits and body bound
  stay their own options. `main` prints each router's reports, each transport's errors, the server
  transport's refusals, each client participant's reports and the gateway's, a client's line naming
  its key. The Rust side's wiring over AMQP 1.0 is ahead: generate reports a
  key of a kind its target does not wire as `WIRING_UNGENERATED`, and init refuses it.
- In the wiring, the keys of one broker kind are one broker transport, each key one of its names,
  and the gateway runs on the in-memory transport. A shaping function of the C# and Rust sides
  shapes a broker's server transport and the gateway, and the wiring sets its own members again
  over what it gives.
- A service over MQTT 5 or AMQP 1.0 gets a `compose.yaml` that starts its broker on the loopback,
  Mosquitto or RabbitMQ. Each start derives the broker's users, names and grants from the variables
  the service's `main` reads, and `.env`, which init writes and git ignores, is the one source of
  their passwords. `init.name` is at most 57 characters, so each token derived from it fits.
  Mosquitto runs under its dynamic security plugin, which refuses a subscription that matches a
  name's topic, its shared form and any wildcard among it, to a user it does not let read every
  name the filter matches, SUBACK 0x87.
- A second `beadc init` in a service's folder adds a side, a transport, a gateway or a selector:
  its files alone, the choice in `beadc.yaml`, and each password `.env` lacks. It writes over no
  file the first init wrote, and `BEADC-TODO.md` gives, as a diff, the lines the choice adds to
  each, `main` and the manifest among them.
- The C# side's `Client<TTransport>`, a client over any transport, with `ClientOptions`.
- CI's `init` job writes each project of `tools/init-rows.json` whose choices init writes, from an
  empty folder, with Bead's libraries packed from the commit as a release gives them. It builds
  each under its language's gates, then runs each client against each server, on Linux, on Windows
  and on Node 24.9: on init's own contract, the client sends `Echo` the text `bead`, and checks it
  comes back. A broker row runs against one broker a kind, the server row's where it holds that
  kind, each other process a user of its own. The rows are a 2-way covering set, which
  `tools/check-init.mjs --rows` holds. beadc's image job inits a project through each wrapper, with
  no network.
- `node tools/ci-scope.mjs --run --quiet` holds what each command prints: a line for one that
  passes, with its time, and the last 150 lines of one that fails.

### Changed

- The spec moves to 0.19.0 (`spec-v0.19.0`), its companion, `spec/debugging.md`, to 0.12.0
  (`debugging-v0.12.0`), and the transcoding's companion, `spec/transcoding.md`, to 0.9.0
  (`transcoding-v0.9.0`).

- The documents are brought to 0.18.0: the records and the root README state the libraries
  attached to each release, a failure's escaped detail and init's wiring as what holds, and the
  records' open items as ahead in the index.

- Spec 15.31: a deployment's MQTT 5 broker refuses, SUBACK 0x87 or another code of 0x80 or more, a
  subscription that matches a name's topic, its shared subscription among it, from a link it does
  not let read every name the filter matches, as record 0038 places who may accept on subscribing a
  name. A check made only at delivery lets such a link join the name's group and drop its share of
  the OPENs. Init's servers serve each name ungrouped; a name served in a group relies on the
  refusal. `tools/mqtt-broker.mjs` runs Mosquitto under its dynamic security plugin.
- A broker's server transport refuses a name its names give twice, as it refuses a name another
  server transport of its participant serves (spec 15.16).
- A parcel its broker or its adapter refuses is reported, naming the refusal (spec 15.21). Over
  AMQP 1.0, a sending session its broker ends reads alike on every side:
  `the broker of {id} ended the session that sends to {inboxes|names}: {condition}`.
- An adapter's refusal of a publication names no topic, and reads alike on every side: an MQTT 5
  PUBACK's, `the broker of {id} refused a publication, PUBACK 0x87`, where the C# side named the
  topic in words of its own; a PUBLISH or a message past its bound; an AMQP 1.0 `modified` outcome.
  An adapter tells its link's loss before it fails what that link held, so a loss is never reported
  as a refusal.
- The wiring's `stop` disposes every part, whatever an earlier one did, and gives the first error
  once all were asked; its addresses nest under `server`, beside `gateway`.
- On the TypeScript side, a gateway's `start` is typed `ITransportServerAddress`, the shape it
  gives, as the other sides give a `TransportServerAddress`.
- `beadc init <name>` writes a contract alone; with `--language`, one service in one language. It
  no longer writes an output for every language.
- `beadc check`, `blueprint` and `generate` refuse a `source.contract` whose version differs from
  its contract's `contract.version`.
- `beadc check` refuses, in a C# namespace, a message or an enum named as a service's
  `<Name>Resolvers` or `<Name>CommandResolvers`, or starting with `BeadWiring`.
- beadc's TypeScript target writes an `oxlint-disable-next-line` line for tsgolint's
  `no-meaningless-void-operator` before each runtime contract's `void`. An HTTP client with no
  procedure to answer calls `createHTTPCaller` for its checks alone, with no unused `caller`.
- The Rust test kit's compiler-backed surface checks find the core's libraries from Cargo's JSON
  messages, so they hold under the build-directory layout Cargo 1.100 makes its default.
- beadc's image is distroless, on `gcr.io/distroless/nodejs26-debian13`: the same Node 26.13.1, with
  no shell, no package manager, no npm and no Corepack.
- The page's bar, where its contents are a sheet, holds the mark alone at its left, then the
  section being read, a button that opens the contents, then the demo and the theme. The language
  moves to the contents' foot, English and Français written out, the page's own marked; on a
  desktop, the bar's language reads EN or FR.
- CI runs the jobs a change reaches. `tools/ci-scope.mjs` maps each path a feature branch or a pull
  request into `develop` changes to the jobs that read it, a path no rule names reaching every job;
  `develop`, `main`, a release, a hotfix and a run by hand run every job, and `CI ok` holds each
  job to its scope. `node tools/ci-scope.mjs --local` prints the same jobs' commands before a push,
  and the root's format check moves to the `commits` job, which every change runs.
- The page, the demo and the DevTools panel take their skin from one folder,
  `implementations/typescript/skin/`: the two base sheets, Bead's skin over them, the top bar, the
  theme's script and the mascot. The DevTools extension's package holds the panel's two sheets
  under `skin/`.
- The Node tools that download a pinned file try again on a network error, a 408, a 429 and a 5xx, and
  hold the bytes to their pin. One module, `tools/fetch-pinned.mjs`, makes each download.
- CI's TypeScript job runs in parallel: its tests in two shards on each Node line, the DevTools
  extension's tests and the demo's, with the page's accessibility, in legs of their own beside
  them, and the shards' coverage, which c8 reports as one run's, held to the same floor after them.
- CI's slowest jobs run in parallel. The Rust job's lints and documentation, its tests under
  coverage, its fuzz targets' build and its tests on Windows each run in a job of its own, beside
  its format, its build, the interop's binaries and cargo-deny, which the interop with the Rust
  side alone waits for. The Rust side's cases and interop over MQTT 5 run beside the other sides',
  against a broker of their own, and beadc's tests on its image beside its wrappers' tests.
- The guides for teams pin 0.17.0 and its image, their scenario built and run again against its
  runtimes: getting started says how a client in Node connects by `localhost` and what the
  WebSocket server bounds, and the recipes tell the closes those bounds make and read the
  transport's `messageBytes` gauge.
- The spec says what every side already does where its words fell short. A request's answer and a
  gateway call's are among the writes by which a server learns its client went. A server holds a
  fixed bound of what it reads ahead on an HTTP/1 socket, never what its memory allows, and the
  two ways a socket is not kept are named. A transfer coding's name is compared in any ASCII
  case. Three platforms' answers to a `Content-Length` past 2⁶³ − 1 are named, and 13.4's connect
  rule is an item of its own. The conformance files hold:
  - a coding named in any case;
  - a `Content-Length` of 2⁶⁴ − 2 and 2⁶⁴ − 1;
  - a name under `.localhost.` at every server;
  - a field with no auth-scheme at the gateway;
  - what a WebSocket server reports as it fails a connection.
- The spec and its companions say more of what every side does. A requester reserves a
  subscription's call id once its server's failure ends it, and a field path's `true` and `false`
  are lower case alone. The spec states how its version moves, `idleTimeout`'s ceiling and
  record 0059. `spec/check.py` refuses a reference to a section its document does not have, from
  either companion or from `spec.md`, and a companion's reference to `spec.md` in any form but its
  own. A participant's stop tells each name it lets go after its CLOSEs, one its adapter lets go at
  once included, unless it heard its link lost first. A server transport's stop that its
  participant stays linked through does the same. Twin tests hold `linkCredit`'s default and
  debugging 2.1.
- On the TypeScript side, a resolver's synchronous throw is reported as a later failure is, so the
  failures of resolvers are reported in the order they come, as on the other sides.
- The TypeScript and C# WebSocket servers fail a 64-bit length with its top bit set at that length's
  first byte, with 1002.
- The C# WebSocket client, and the C# MQTT 5 and AMQP 1.0 adapters, ask their provider outside the
  call to `Connect` or `Start`.
- An HTTP caller gives one detail for raw event data that is not standard padded base64, on every
  side: `an HTTP raw event holds standard padded base64`.
- Each side's tests may replace the platform's clock that Bead's own bounds of a platform run on: a
  heartbeat, a close timeout, a disconnect's `DELETE`, a socket's pace. Each stack holds it where it
  starts, the real clock unless a test replaces it (decision 0011).
- The Rust side's transports expose the clock they run on, their platform's when given none, as
  the other sides' do. A server or a router given another clock over one of them is now refused,
  where it ran on the clock it was given: give that clock to the transport instead. Two platform
  clocks on one runtime are one clock, read from one monotonic origin, so two transports given none
  still join. `Clock` is now `Any`.
- The Rust side's HTTP and WebSocket server facades refuse a server given a clock over a transport
  given none in the words every side's server writes: "a server runs on the clock of its
  transport, the platform's, and was given another, one of its own".
- A list held to rules is refused for the first rule any item breaks, in the order the rules are
  stated. Spec 15.14 states a join's: none given, an element that is no transport, a join among
  them, two of one type, then two clocks; transcoding 3.9 judges every route's own rules before a
  tie between two. On each side:
  - the TypeScript side judges a join's rules one at a time over every transport, and refuses an
    element that is none or no object in its own words, `a join takes transports, not …`, and a
    transport that names no clock as a router does, `which names none`;
  - the C# and Rust sides judge a join's clock after every rule of its types;
  - the Rust side judges a gateway's ties after every route's own rules, as the other sides do.
- Each number a wire format's standard defines is a named constant, after its standard and section,
  under one name on every side. That covers RFC 6455's frame head and close codes, MQTT 5's fixed
  header, Variable Byte Integer and Reason Codes, AMQP 1.0's format codes, protobuf's wire types and
  varint, UTF-8's and UTF-16's ranges, and RFC 8259's characters. `tools/wire-names.tsv` holds the
  names, and each side's lint holds its modules to them.
- **Breaking:** a router's transport names the clock it runs on, on every side. On the
  TypeScript side, `clock` is required on `IRouterServerTransportLike`,
  `IRouterClientTransportLike` and `IJoinableTransportServer`, and a join's `clock` is always
  one. On the Rust side, `ServerTransport::clock` and `RouterClientTransport::clock` return a
  `SharedClock` and have no default. A router, a server or a client over a transport of the
  application's own that names none no longer runs on the clock it is given, or on the
  platform's. Give the transport that clock, or the platform's: `PLATFORM_CLOCK` on the
  TypeScript side, and on the Rust side a `SystemClock` built with the transport by
  `SystemClock::new`, which refuses outside a runtime. A transport that names none at run time,
  from a JavaScript caller or past C#'s nullable annotations, is refused as the layer is built.
  The C# side's `Clock` was already required.
- **Breaking:** an idle HTTP socket or HTTP/2 session closes past `headersTimeout`, 30 s by
  default, on every side, its gateway's own listener and a WebSocket server's address before its
  upgrade among them; a PING keeps no HTTP/2 session, and one whose answer is under way is kept.
  The C# side's idle socket closed at 130 s, and the TypeScript side's transport now sets its
  server's `keepAliveTimeout`, which an application's `createServer` no longer sets. Under TLS, a
  handshake not done within `headersTimeout` closes on every side. The C# HTTP client and
  gateway let an idle pooled socket go after 4 s, as the other sides do, under every server's
  bound at its default; a `headersTimeout` under 5 s races a pool that no `Keep-Alive` hint tells,
  as Kestrel and hyper send none.
- **Breaking:** a broker adapter is refused as it is built given a password or a password provider
  over a leg in the clear to a host off the loopback: `mqtt` or `ws` over MQTT 5, `amqp` over AMQP
  1.0. Its new `securedElsewhere` lifts that refusal where TLS terminates before the broker, or a
  tunnel or a network keeps the leg confidential, and leaves the adapter's `isSecure` as its URL
  says. An AMQP 1.0 adapter over `amqp` to a host off the loopback is built only where its
  application sets `securedElsewhere`. A broker URL that holds user information is refused as it is
  built on every side, the C# side's user-only URL among them, which it used to drop (spec 15.26,
  15.33).
- A client transport's dispose is final on every side. It cancels a reconnection under way, and a
  connect or a reconnect after it is refused, `the transport client is disposed`. A later dispose
  settles with the first (spec 15.15). A client's later dispose settles with its first too, and
  gives its outcome.
- A client's router has an awaited dispose: TypeScript's `[Symbol.asyncDispose]`, which a router a
  client's layers build must have, and C#'s `RouterClient.DisposeAsync`.
- The Rust side has `ClientTransport`, and `Client` owns its transport's lifetime: `disconnect`,
  `reconnect`, and a `dispose` that closes its transport after its router and gives its failure as
  a `RouterError`.
  - Each transport client's `dispose` is its clean close, then the drop; `close` goes. Its
    `disconnect`, `reconnect` and `dispose` are reached through `RouterClientTransport` and
    `ClientTransport`.
  - `RouterClientTransport::disconnect` takes the disconnect's options and gives its end.
  - The Rust wiring's `stop` gives a client's failure, under the generated-code contract 10.
- Each runtime holds the generated-code contract 10, `GENERATED_CODE_SUPPORTS_VERSION_10` and
  `GeneratedCode.SupportsVersion10`: a client's dispose disposes its transport once its router's own
  dispose ran. The Rust wiring names it; the TypeScript and C# wirings keep naming 9.
- A broker client's connect whose OPEN its broker refuses fails with a connect error,
  `its broker refused an OPEN: …`, whose cause is the adapter's error, on every side. The C# side
  threw the adapter's `IOException`, the TypeScript side its `GenericError`, and the Rust side a
  connect error in the adapter's words.
- `docs/support.md` states six more open differences of a broker's server transport: the order of
  `names` and `up` at a start that links its participant, and its let-go after a link loss, on two
  overlapping stops, on a refusal after a relink, at a connection's end and on a name a rejoin asked.
  `UNTESTED_OPEN` is 62.
- `spec/transports.json`'s case of a frame that breaks RFC 6455 also sends a 64-bit length with
  its top bit set, which fails its connection with 1002 ahead of the 1009 its length would draw
  (spec 15.3). The C# player reads a frame's announced length as unsigned.

### Fixed

- Each MQTT 5 adapter fails its start on a CONNACK whose Session Present is 1, which a broker
  must not answer to Bead's Clean Start 1, and closes its network connection, as MQTT-3.2.2-4
  asks, reading nothing past that CONNACK; as at any failed start, it sends no DISCONNECT. A
  broker that answers so no longer links. Behind a CONNACK of Maximum QoS 0, the TypeScript and
  C# adapters no longer hand on or acknowledge what came after it (spec 15.26).
- The local accessibility sweep passes its page URLs through Git Bash on Windows without path
  conversion, while other scoped commands keep Git Bash's path handling.
- `check-init` gives each run a fresh NuGet cache under its work folder, so a reused `--work`
  reads the packages that run packs, including a repack of the same version.
- `check-init` refuses a Windows server that does not exit within 15 s of its kill.
- `check-init` and a native MQTT fixture draw fresh ports when a competing listener takes one
  between its probe and its bind. Each start tries at most three times, after the failed child
  ends; other startup failures are reported at once.
- beadc's wiring and init templates escape each language's reserved identifiers and keep service
  bindings clear of the wiring's own names, including `Class`, `Client`, `Options` and `Async`.
- `beadc` refuses a `blueprint` or `openapi.out` destination that overwrites a source or a project's
  own file, or whose name does not end in `.json`, before writing.
- `beadc generate` checks real output paths before writing, refusing a junction or symbolic link
  that leads outside its project, including below an output folder.
- A TypeScript service's `BEADC-TODO.md` runs `npm run check` before `npm start`, and names the
  check that reports missing options after a second init.
- Init's `.env.example` comments every variable, so copying it leaves the defaults of `main` and
  Compose in effect; a setting is uncommented with its value filled in.
- `beadc init` writes `.env` with owner-only permissions, including when a second init adds a
  broker password.
- `beadc init` writes a contract's path relative to its project, with slashes, and accepts its
  equivalent forms on a second init.

- The joined server transport's tests check each type and clock is read once, in order, and that
  a failed read throws the same exception, on the TypeScript, C# and Rust sides.

- The Rust metrics registry copies its series under its lock and formats the exposition outside
  it, so writing an exposition holds no count behind it.

- The Rust side provides `filter_envelope_debug` over an envelope listener, with the same filters
  as `filter_debug` and the other sides' wrappers.

- The whole-filter twins hold parentheses and separators as literal patterns, and a lone surrogate
  on the TypeScript and C# sides.

- The credential twins hold an HS256 verification key's string to its issuer and algorithm, with
  no secret in it on the C# side.

- The MQTT and AMQP broker tools remove their containers' anonymous Docker volumes at stop and
  when a published port cannot be read.
- A C# HTTP server sends a request's head once it waited 40 ms unanswered, even when the answer
  comes before the exchange's flow runs again. That answer used to go whole, with its length.
- A C# joined transport keeps the first transport's clock as read and validated at construction,
  even when a custom transport exposes another clock on a later read.
- A C# client router refuses a default JWT credential with no token as it is built, as the other
  sides do, in their words: `a call that presents a JWT gives its token, a string`.
- The C# side's WebSocket connection grew a new writer for each message of several reads, so a
  message of 64 KiB allocated about two-thirds more than in 0.16.0. It now gathers such a message
  in a buffer rented from the shared pool, given back once the message is whole, and copies a
  message of one read straight.
- A hook that throws as it is told a call's hand-off fails that call alone, on every side. The call
  is cancelled once its request went, and its hook is told nothing more. On the TypeScript side the
  throw is no longer left unhandled. On the C# side the call no longer waits out its timeout, and a
  call-id hook's throw no longer holds the call's id.
- On the C# side, a session timer that a touch replaced no longer ends the session.
- A C# in-memory connect hands on what its server sent as it drew the connection before the connect
  settles, so a reconnection that its message listener cancels is cancelled, as on the other sides.
- A TypeScript HTTP server no longer hands on a request it held for a paused connection once an
  answer ended its exchange. A C# HTTP server writes that answer as it comes, not once the
  connection resumes.
- The HTTP gateway refuses a start after its dispose (`the gateway is disposed`) on every side. A stop
  or a dispose that overtakes a start leaves nothing listening. On the C# side, two starts at once no
  longer both listen.
- The C# MQTT 5 adapter lets a subscription go only once it handed on each message its broker sent
  before the UNSUBACK, and its participant reads the let-go behind them. MQTTnet hands a PUBLISH on
  later than the acknowledgements read after it, so a group member that stopped could see its name
  let go before an OPEN that came first. It then refused that OPEN 503 once its link was stopping,
  the REFUSE never went, and the client waited out its connect.
- `beadc init`'s broker start scripts refuse a token past 64 characters, as spec 15.16 bounds one.
- The C# AMQP 1.0 adapter holds a name while it attaches the name's receiver again, after its
  broker ended it. A subscription meanwhile is held at once, with no second receiver. An
  unsubscription or a stop meanwhile lets the name go at once and ends that receiver's session,
  which gets no credit, even when its ATTACH is answered later. Once that receiver has its credit,
  an unsubscription waits for what it handed on to be settled. A name whose receiver its broker
  ended just as it attached is held by that reattach alone, so the next unsubscription lets it go.
  A second receiver took credit and outlived the let-go, an unsubscription could settle while a
  message was on its way to its participant, and a stop let the reattach take credit.
- The TypeScript AMQP 1.0 adapter gives up attaching a name's receiver again past
  `connectTimeout`, its link lost, and attaches none again during a stop. Its stop ends at once the
  session of a receiver it attaches again. It gives no credit to a receiver whose session it ended:
  it sent a FLOW after that session's END, which AMQP 1.0 §2.5.5 forbids.
- On the TypeScript and C# sides, an AMQP 1.0 adapter gives a name's first receiver no credit when
  an unsubscription met it as it attached. Its broker could send it messages before its DETACH, and
  under at most once such a message was lost.
- A call made just before a client's dispose, or within a telling of its router, goes before its
  transport closes (spec 9.1). TypeScript's `createClient` and C#'s `Client<TTransport>`,
  `WebSocketClient` and `BeadHttpClient` await their router's own dispose. Such a call failed
  `the transport client is closed, not open`, or rejected as answered after a dispose though it
  never went.
- A C# broker client's connect given up as its ACCEPT comes resets the connection that ACCEPT drew.
  That connection was left open at both ends.
- A broker client's connect whose connection ends as it opens fails naming what ended it, on every
  side: its broker's refusal, or a loss of its own, in its words, as the cause; its link's loss or
  takeover in the words a connect awaiting its answer gets; and
  `the server closed the connection as it opened` stays for its server's CLOSE, RESET or departure.
  Nothing of it is reported. Before, every such end failed in the server's words.
- A broker client reports a refusal only for the connection its connect returned open last, held or
  let go, on every side (spec 15.21). One of a connection whose connect did not open, or that a
  later connection's opening replaced, is reported nowhere. The C# and Rust sides told a refusal
  that came while a connect was under way, and dropped a refusal of a let-go connection while a
  later connect was under way behind its ACCEPT. Every side told a refusal of a let-go connection
  once a later connection had opened and been let go too.
- A Rust broker client's connect is decided in its opening turn. A timeout or a cancel that comes
  once the connection opened fails nothing. Before, it could fail a connect that had opened, tell a
  close and report its RESET's refusal.
- A broker client whose participant's stop began as its connect linked or opened fails that
  connect, stopped as it connected, with no cause, on every side. The C# and Rust sides could open
  the connection the stop then closed, and the C# side's failure carried a cancellation as its
  cause.
- A C# or Rust broker client's connect fails at once as its link goes down while its OPEN's word is
  out. It awaited that word, then called the link's loss a refusal of its OPEN.
- A broker participant traces a `report` only for what it or one of its transports tells on its
  `error` (debugging 13.6). A refusal a client drops, and the end that fails a connect, traced one.
- The C# side's participant tells a name its adapter lets go at once, as an AMQP 1.0 adapter does
  for a name whose receiver is attached again, after its stop's CLOSEs, on its own stop and on a
  server transport's, in the order the TypeScript and Rust sides tell it.

### Security

- An OPEN whose id is no token does not read, at every layout: its acceptor drops and reports it,
  answering nothing, so no client of a name makes a server publish to a topic MQTT 5 forbids and
  lose its broker link with every connection it held. The id no longer reaches a refusal's listener
  raw. Every adapter refuses a topic that is not of tokens (spec 15.17, 15.24).
- Over AMQP 1.0, a deployment grants write on every token's inbox by one pattern, never a list,
  since a refused write ends the server's sending session with each publication it held. `beadc
  init`'s RabbitMQ script and the fixture write it (spec 15.38).
- Past `maximumConnections` or `maximumConnectionsPerAddress`, an OPEN takes the place of the
  oldest half-open connection, which is RESET, rather than being refused while forged OPENs hold
  every place. A group lets its name go for its open connections alone (spec 15.18, RFC 4987
  §3.4).
- A broker link's CONNECT and its SASL PLAIN carry a password off the machine under TLS alone,
  unless its application says the leg is secured elsewhere (RFC 4616 §5). The TypeScript side no
  longer sends a URL's password in its CONNECT, which passed none of Bead's password checks, and the
  refusal of a URL's user information names nothing of it.
- The message of the error that is a failure writes its detail escaped on every side, as a JSON
  string holds it, with DEL, the C1 controls, the line and paragraph separators and the explicit
  bidi characters written `\u` too: a peer's detail no longer breaks that message's line or drives
  a terminal (spec 7.7; CWE-117, CWE-150). The error keeps the detail as it came, and `escapedOf`,
  `Escaped.Of` and `escaped_of` escape any text alike. `beadc init`'s mains and `examples/hello`
  escape once each piece of a peer's text they print (an answer, a notification, a detail, a
  violation's words, an error's message, a failure's as the library wrote it), and write their
  run's last error as one line before they exit 1.

## [0.17.0] - 2026-11-24

### Added

- beadc's image is published on GitHub's container registry at each release,
  `ghcr.io/francisdesjardins/beadc:<version>`, for linux/amd64 and linux/arm64, by
  `.github/workflows/image.yml`: each platform built natively and tested, its index attested by
  GitHub and signed keylessly by cosign. Each image is built, attested and signed on its release's
  tag, its provenance naming the tag and its commit, and the release's run verifies it as the README
  tells a reader to; 0.16.0's alone was dispatched from develop, which built its tag. A team
  verifies it with `gh attestation verify` and `cosign verify` and pins it by its digest in
  `BEADC_IMAGE`; the wrappers pull it by version. The packages stay unpublished, and the options
  keep 58500 (decision 0055).

### Changed

- The spec moves to 0.18.0 (`spec-v0.18.0`), and the transcoding's companion, `spec/transcoding.md`,
  to 0.8.0 (`transcoding-v0.8.0`); `spec/debugging.md` stays 0.11.1.

- The workflow that implements a settled design is `bead-implement-every-side`, and it runs the
  Rust side by default, beside the spec, TypeScript and C#.

- The documents are brought to 0.17.0: the records, the matrix and the READMEs state the client's
  loopback, the read-ahead and `Content-Length` bounds and the WebSocket message's budget and rate
  as what holds, and a step over HTTP/2 in the conformance files as ahead.

- The guides for teams take beadc's published image: getting started verifies 0.16.0's with `gh
  attestation verify` and `cosign verify`, pins it by its digest and builds its scenario with it,
  and shows the two timeouts of a call whose resolver waits on a person.
- The C# side's MQTT 5 and AMQP 1.0 adapters race a name's address families, as its WebSocket and
  HTTP clients do, through Bead's own connect: a connect by `localhost` to a server on `127.0.0.1`
  alone no longer waits out Windows' two-second refusal of `::1`.
- In Node, the TypeScript side's default WebSocket client, HTTP client and caller reach a host on
  the loopback through undici's own `WebSocket` and `fetch`, with an `Agent` of the client's, where
  the optional peer undici resolves. Where it does not, they keep Node's global `WebSocket` and
  `fetch`, which a client does not own: it judges a localhost name by its name, as over a dialer its
  application gives, and the support matrix's row `A host on the loopback connected directly, a
  localhost name asking no resolver` says so, of kind platform for the WebSocket client; for the
  HTTP client and caller, which `node:http` could carry, it is the open row `A localhost name over
  the TypeScript HTTP client and caller in Node without undici`.
- The support matrix gains an open row, `The platform's proxy, for a host off the machine`: the C#
  side's handlers read `HttpClient.DefaultProxy`, Node's global dialers the environment's proxy
  under `NODE_USE_ENV_PROXY`, MQTT.js the SOCKS proxy `MQTTJS_SOCKS_PROXY` names, and the Rust side
  none. `UNTESTED_OPEN` is 42.
- Spec 15.12: over HTTP/1, a server holds no more of a socket than a bound of its own of what it
  read behind the answer under way, and past it reads nothing more of that socket until the answers
  ahead end, keeping it. Each request pipelined is answered in its turn, however many come in one
  write. A server that reads nothing more of a socket learns its client went by a write that fails.
  The TypeScript side stops reading a socket past 32 requests unserved and resumes it at 16, and
  across its sockets holds 65,536 at most; a head Node parsed in part behind them is still timed by
  `headersTimeout`, which resets a socket whose answer ahead is held that long. Transcoding 10.2 inherits the rule, 8.6 says how a stream
  learns its client went, and 8.7 that a stream whose heartbeat is without end outlives a client
  gone unseen.
- `spec/transports.json` and `spec/transcoding.json` take a step, `behind`, which writes requests on
  an exchange's socket in one write, never awaited, 65,536 octets at most. An `expect` of a status
  reads the next response on its socket, and an `expect` of `end` reads that nothing came past the
  responses read. A case in each pipelines requests behind an answer held and has each answered in
  its turn, the socket kept, and `responses` gains several responses on one socket. The support
  matrix's open row on requests pipelined becomes a platform row: what each platform reads ahead,
  and when each side sees its client leave.
- Spec 15.12 and 15.2's step 1: a `Content-Length` is counted to 2⁶³ − 1, the largest signed 64-bit
  count, by its number, its leading zeros counting for nothing. One past it is answered as HTTP's
  own refusal, before anything else of the request is judged: 400 unmarked over HTTP/1.1 and at a
  WebSocket's address, its connection closed, and its stream reset `PROTOCOL_ERROR` over HTTP/2.
  The TypeScript and Rust HTTP transports, gateways and WebSocket judgements answered such a
  request after its host, 403 `host-refused`, or when the host was taken, 400 `malformed`, 413
  or 415. The Rust judgement counted no length at any value. RFC 9110 §17.5's 413 is a row of the
  support matrix's "Leveled down". The platform rows keep hyper's 431 at 2⁶⁴ − 2 and 2⁶⁴ − 1,
  Kestrel's `GOAWAY` and h2's reset of more than 19 digits over HTTP/2. Two cases of
  `spec/transports.json` and an exchange of `spec/transcoding.json` play it.
- Transcoding 2.4, 7.6, 7.7 and 10.1: under `bearer-jwt`, a gateway reads an `authorization`'s
  auth-scheme as RFC 9110 §11.1 reads one, its longest run of `tchar`. Another auth-scheme, or
  `Bearer` alone, presents no credential, as RFC 6750 §3.1 reads a request that attempted no
  `Bearer` credential: a procedure that needs no session runs, and one that needs one answers 401
  with the challenge alone. `Bearer` followed by neither a space nor the field's end, a tab among
  it, is refused 400 `malformed` before its body is read, with `error="invalid_request"` beside
  the challenge, as two `authorization` fields are under `bearer-jwt`. What follows `Bearer`'s
  spaces is its token as it stands, which its server judges. Every gateway answered each of these
  401 `invalid_request`, `an auth-scheme but Bearer`, once its body was read. A 401
  `SESSION_REQUIRED` carries `error="invalid_token"` only where a credential of the challenge's
  auth-scheme came, under `elsewhere` too. A generated client raises `PAYLOAD_UNDECODABLE` for
  the 400, as for any `malformed`. Transcoding's rows 7.6.27 and 7.6.28 become 7.6.26 and 7.6.27.

### Removed

- The gateway's own failure `scheme` and the options of a problem of the gateway's own, on every
  side: TypeScript's `OwnFailure` `'scheme'` and `IOwnProblemOptions`, C#'s `OwnFailure.Scheme`
  and `OwnProblemOptions`, the Rust side's `OwnFailure::Scheme` and `OwnProblemOptions`. A
  problem of the gateway's own takes its failure and its detail. `spec/transcoding.json`'s `own`
  loses `scheme`.

### Fixed

- The C# side's MQTT 5 adapter tells its link lost when the packet that ends it comes in the same
  read as its CONNACK. MQTTnet 5.2 could read that packet before it held the task of its own
  receive loop, and then never said the link disconnected, so the adapter kept a dead link up and
  told no down. A read past the CONNACK now waits until the connect returned.
- The C# and TypeScript sides' WebSocket servers close their own refusal of an upgrade whose body
  is still coming in stages, its socket closed once 2 seconds pass, as their HTTP transports and
  gateways do. The C# side left that socket to Kestrel, which reset it about 6 seconds later; the
  TypeScript side left it to Node, which reset a client still sending as soon as the refusal was
  written, before the client could read it.
- The C# side answered `200 content-length: 0` to a chunk size of 2³¹ or more, on its HTTP
  transport and its gateway. It now answers 400 unmarked and closes (spec 15.7, 15.12; RFC 9112
  §7.1). A case of each conformance file plays a size past 2⁶⁴ − 1, and `spec/transcoding.json`'s
  exchanges can expect a socket's end.
- The Rust side's JSON form read an `Any` whose type URL names its type with a leading dot,
  `…/.google.protobuf.Any`, which the TypeScript and C# sides refuse, and wrote it back otherwise.
  It now names a type by its whole name alone, on reading and writing, and refuses that `Any` as an
  `Any` of a type its definitions do not hold.

### Security

- A client connects `localhost` and a name under `.localhost` to the loopback itself, `127.0.0.1`
  then `::1`, raced as RFC 8305 races its attempts, each kept until one connects, a connect given
  up ending them all, asking no resolver, and every host it judges on the loopback through no proxy,
  on every dialer it owns (spec 13.4, decision 0054). A host is read once, by the URL Standard's
  host parser, an `mqtt:` or `amqp:` host among them, so `127.0.0.1.` is connected to `127.0.0.1`
  and asks no resolver. A host that parser fails on, such as `foo.123`, is refused before any socket
  opens, which the C# side, through .NET's `Uri`, dialed until now. A credential judged secure no
  longer crosses where a resolver or a proxy sends such a name. Over a dialer the client does not
  own, one its application gives, a page's, or its platform's own, Node's global ones where undici
  does not resolve, it judges the name by its name, and spec 13.4 states that residual.
- A `.localhost` name that a hosts file or a container's `extra_hosts` maps elsewhere reaches the
  loopback, and a connect whose every attempt failed there says that it went to the loopback and
  asked no resolver; no option points such a name elsewhere.
- Spec 15.12 and 15.2's step 1: a request whose `Transfer-Encoding` lists a coding before its
  `chunked`, `gzip, chunked` among them, is refused as HTTP's own: 400 unmarked over HTTP/1.1 and
  at a WebSocket's address, before its host is judged, its connection closed. Every side's HTTP
  transport and gateway took such a request and handed on its body still coded; a WebSocket's
  address refused it 400 `malformed`, marked, at step 6. RFC 9112 §6.1's 501 is a row of the
  support matrix's "Leveled down". Two cases of `spec/transports.json` and an exchange of
  `spec/transcoding.json` play it.
- Spec 15.12: over HTTP/2, a request carrying any field RFC 9113 §8.2.2 makes malformed
  (`connection`, `proxy-connection`, `keep-alive`, `transfer-encoding`, `upgrade`, or a `te` but
  `trailers`) has its stream reset `PROTOCOL_ERROR`, where the spec named only `transfer-encoding`.
  A `te` is taken as `trailers` in lower case alone. The TypeScript side took `Trailers`, and now
  resets it as h2 and Kestrel refuse it, a row of the support matrix's "Leveled down". Kestrel ends
  the session of a `connection` or such a `te`, a row of its "Differences". `spec/transports.json`
  plays a final coding other than `chunked` with no `Content-Length` beside it, and every framing
  refusal at a WebSocket's address, to the socket's end. Both conformance files play a signed
  `Content-Length`, which Kestrel reads as its number, the C# side excused by the row "A signed
  `Content-Length`".
- Spec 15.3 and 15.12: a WebSocket server holds each message partway to `messageBytesBudget` and
  to `minimumBodyBytesPerSecond` past `bodyGracePeriod`. Every byte its frames bring is charged,
  and 128 a frame. A charge that would pass the budget casts off connections with 1013, byte by
  byte, a frame's head once whole, the largest first, as Redis casts off its clients; for a
  connection that reads, a write's cut never chooses whom, and a paused connection is charged what
  its read before the pause brought. A message too slow fails with 1008. Every side reads frame
  heads itself: 1009 at the head that takes a message past `maximumMessageBytes`, 1008 past
  `maximumMessageFrames` (16,384), and 1002 at a head RFC 6455 forbids. A verdict behind a message
  its router paused on fails at once. From a failure on, nothing more is read: the side sends its
  close, ends its writing where its platform lets it and drops what comes until its peer ends or
  its close timeout passes. A peer could hold a message's memory without end through one-byte
  fragments, or on the TypeScript side pin a read's whole bytes for each fragment. The Rust side
  reserved a frame's announced length at its head, and the Rust and C# sides kept their largest
  message's buffer. Ten cases of `spec/transports.json`, which take a frame's `length` and the
  gauge `messageBytes`, and the place `webSocketTransportServer.bodyGracePeriod` of
  `spec/durations.json` play it; the support matrix gains its feature, three platform rows and the
  open row `The frame a WebSocket client fails at its head`, and its open row on a frame's head
  becomes the platform row `What a WebSocket message's frame costs a side beyond its bytes`. Every
  side fuzzes a tenth target, `websocket-frames`, its meter against its platform's reader (decision
  0056).

## [0.16.0] - 2026-11-18

### Changed

- The spec moves to 0.17.0 (`spec-v0.17.0`), its companion, `spec/debugging.md`, to 0.11.1
  (`debugging-v0.11.1`), and the transcoding's companion, `spec/transcoding.md`, to 0.7.0
  (`transcoding-v0.7.0`).
- The DevTools extension is on the Chrome Web Store, and the page and the TypeScript side's README
  link its listing.
- The `bead-adversarial-review` workflow reviews every lens at xhigh, the spec's and its
  companion's at max only before a freeze that cannot be revised, and its verifier reruns the proof
  of a blocker and a major, a minor's only where reading cannot settle it.
- The page beadproto.dev serves, in English and in French, answers a team's questions in order: one
  contract for every team, the teams that do not speak Bead, evolving without breaking, the
  transports, the same behaviour on every side, debugging and observing, and security. Where Bead
  stands opens it, under a new lede, and the protocol in detail follows, its sections unchanged. Its
  contents come in those two parts; the table of the transports is drawn from `site/src/data.mjs`
  and held to the support matrix's Transports, as the implementations' is; the French page keeps a
  number whole and with its unit by no-break spaces. How Bead is made moves to
  francisdesjardins.ca, and README's "Why Bead" drops the two paragraphs the page dropped.
- Spec 15.3: a side pings a WebSocket connection once nothing of it has been read for `heartbeat`, a
  part of a frame, a control frame and an unsolicited pong each counting. Its ping carries data of
  its own, never empty nor an earlier ping's, and goes ahead of what the side holds unsent; it drops
  the connection once the pong that echoes that data has not come within `heartbeat`, no other frame
  answering it. A peer that keeps sending is never pinged, and a side that pauses a connection past
  about twice `heartbeat` drops it by its own heartbeat (15.12). The TypeScript and Rust sides ping
  so, as the C# side's .NET keep-alive does, each with 8 bytes of a count from 1: the TypeScript
  side counts its raw socket's reads and holds its own send queue in front of `ws`, the Rust side
  counts its stream's reads and queues its ping at the front. The WebSocket cases of
  `spec/transports.json` take a `wait` step, and four cases more play the rule; the support matrix's
  open heartbeat row closes, a pong that waits behind a frame longer than `heartbeat` is a row of
  its "Leveled down", and `UNTESTED_OPEN` is 44.
- The spec, its transcoding and its companion say what holds where the 0.15.0 review found them
  short: `PAYLOAD_INVALID`'s detail as the one a requester reads (7.6); which of step 7's failed
  checks a detail names (5.2); a `localhost` name trusted without Secure Contexts' condition on its
  user agent (13.4); a WebSocket client's extensions (15.2); which request fields are read with
  their lines joined, and which never are (15.12); a backslash that escapes within a string alone
  (17.5); a gateway's `Bearer` separator (2.4), its `content-encoding` (5.1), the order of its
  `proto` reader's refusals (5.2.1) and a `sec-fetch-*` value compared in its case (10.1); and a
  whole debug filter's patterns (6.4, 6.8).
- Spec 15.12, 15.2 and the transcoding's 10.1: a request's body is framed as HTTP frames it. In a
  request without a `Transfer-Encoding`, a `Content-Length` that frames no body — not digits alone,
  an empty one among them, or two numbers in one line or across its lines — is answered as HTTP
  answers it, 400 unmarked over HTTP/1.1 and at a WebSocket's address, its stream reset
  `PROTOCOL_ERROR` over HTTP/2, before anything else of the request is judged; so is one number
  named more than once, which RFC 9110 §8.6 lets a recipient read as that number, a row of the
  support matrix's "Leveled down". A WebSocket's step 6 reads content as a `Content-Length` past 0
  or a `Transfer-Encoding`. Every side's WebSocket judgement refuses so at its step 1, where the
  Rust side's marked these `malformed`, and the Rust HTTP transport and gateway reset over HTTP/2
  the stream of a `Content-Length` in more than one line. Three platform rows of the matrix's
  differences say the rest: the Rust side over HTTP/1.1, whose hyper reads one number in two lines
  as that number; HTTP/2, where Kestrel ends the session; and a signed `Content-Length`, which
  Kestrel reads as its number. Three cases of `spec/transports.json`, an exchange of
  `spec/transcoding.json` and three steps of another play the rule, and the transports'
  generator's `send` takes a list of lengths.
- Spec 15.12, 15.2 and the transcoding's 10.1: a request that carries a `Content-Length` beside a
  `Transfer-Encoding`, in either order and whatever the `Content-Length` holds, is answered as RFC
  9112 §6.3 asks, 400 unmarked over HTTP/1.1 and at a WebSocket's address, before anything else of
  it is judged, and its connection closes once answered (§6.1); so is a request whose
  `Transfer-Encoding` does not end in `chunked` (§6.3 item 4). Over HTTP/2 a `Transfer-Encoding`
  resets its stream `PROTOCOL_ERROR` (RFC 9113 §8.2.2). Every side's WebSocket judgement refuses
  both at its step 1, where the TypeScript and Rust sides marked an upgrade whose final coding is
  not `chunked` `malformed`. A platform row of the support matrix's differences says the rest: the
  Rust side over HTTP/1.1, whose hyper drops the `Content-Length`, reads the body by its
  `Transfer-Encoding` alone and closes. Five cases of `spec/transports.json`, one of them on a
  socket that asks no close, an exchange and a step of `spec/transcoding.json` play the rule, and
  the transports' generator's `send` takes `close`.
- Spec 15.12, 15.2 and the transcoding's 10.1: a request whose `Transfer-Encoding` lists anything
  after its first `chunked`, in one line or across its lines, is answered 400 unmarked over HTTP/1.1
  and at a WebSocket's address, before anything else of it is judged, and its connection closes once
  answered: another `chunked` is one a sender never applies (RFC 9112 §6.1), and a recipient cannot
  tell how a body that names it twice was coded. An empty element after it is refused alike, a row
  of the support matrix's "Leveled down", since Node's parser and hyper refuse it where RFC 9110
  §5.6.1.2 has a recipient ignore it. So is an HTTP/1.0 request that carries a `Transfer-Encoding`,
  whose framing §6.1 calls faulty, at every address. Each side judges both by one predicate,
  `isTransferEncodingFramed`, `RequestFields.IsTransferEncodingFramed` and
  `is_transfer_encoding_framed`, at its HTTP transport, its gateway and its WebSocket judgement,
  where the C# and Rust sides took another `chunked` and every side marked one `malformed` or
  answered an HTTP/1.0 upgrade 426. Four cases of `spec/transports.json`, two of them on a socket
  that asks no close, the HTTP/1.0 one kept alive, and four steps of an exchange of
  `spec/transcoding.json` play the rule, and the transcoding's generator's `framed_by` takes `http`.
- The check of a `proto` payload's records, `checkProtoRecords`, `ProtoRecords.Check` and
  `check_proto_records`, says the record it refused in one set of words on every side: its cause is
  "a proto payload holds" followed by the case, a field's number in 17.9.5's, and its depth cause
  "a proto payload nests a message more than 100 deep below the top one". The TypeScript side reads
  a tag as a varint of 5 bytes at most, as the C# and Rust sides do, so every input reaches the same
  case; no payload's outcome moves (decision 0028).
- The companion's 1.2 points to the spec for what a constrained profile conforms to, in place of a
  list of its sections, and the spec's 9.2, step 3, drops its comparison with two HTTP/2 servers,
  the bound and Rapid Reset's CVE unchanged.
- Spec 15.12 says when a server closes over HTTP/1: a refusal of its own of a request that declares
  a body carries `connection: close`, whatever of the body was read, and closes in stages; one of a
  request that declares none carries no `connection: close` of its own over HTTP/1.1 (RFC 9112
  §9.5); what HTTP refuses of its own closes. A server answers a connection's requests in their
  order and serves none behind an answer that closes it, none judged, handed on or told (§9.3.2,
  §9.6), so it serves a request once the answers before it ended. The transcoding's 10.2 holds a
  gateway to it. The gateways' twins carry the same closing cases on every side, and new twins hold
  a bodiless refusal that keeps its connection, a refusal of a body still coming closed in stages,
  and a stream asked over HTTP/1.0 closed for want of a length, nothing served behind it.
- The documents are brought to 0.16.0: the records, the matrix and the READMEs state the heartbeat
  on silence, the HTTP framing refusals and the service of a connection's requests in their order
  as what holds.
- The guides for teams are brought to 0.16.0, their scenario built and run again in Node: the
  DevTools extension comes from the Chrome Web Store or is built from the clone, the guides say no
  package or image is published, and getting started says that Bead has not run in production and
  that before 1.0.0 a minor may break.

### Fixed

- The C# HTTP transport and gateway close the connection of a request that carries a
  `Content-Length` beside a `Transfer-Encoding` over HTTP/1.x on every 10.0 patch of ASP.NET Core:
  on Kestrel 10.0.0 to 10.0.9, or under its switch `AllowKeepAliveAfterCLTE`, they served it by its
  `Transfer-Encoding` and kept its connection, so a request smuggled behind its chunked body was
  served too (RFC 9112 §6.1, §11.2). Each refuses it 400 unmarked by its own `connection: close`,
  reading the `X-Content-Length` Kestrel leaves in place of the `Content-Length` it removes, and so
  does the WebSocket server; a client's own `X-Content-Length` beside a `Transfer-Encoding` is
  refused alike. Over HTTP/2, the transport and the gateway reset the stream of a request that
  carries a `transfer-encoding`, a `keep-alive`, a `proxy-connection` or an `upgrade`, which RFC
  9113 §8.2.2 makes malformed and Kestrel hands on, where they answered it.
- The TypeScript gateway and the C# HTTP transport and gateway close the connection of an HTTP/1.0
  request that carries a `Transfer-Encoding`, as RFC 9112 §6.1 requires: under
  `Connection: keep-alive` they read it as chunked, kept its connection and served a request
  pipelined behind its body. Each refuses it 400 unmarked with `connection: close`.
- The TypeScript HTTP transport and gateway serve no request pipelined behind an answer that closes
  its connection, as RFC 9112 §9.6 requires and as Kestrel and hyper read none: a refusal of a body
  that still comes, a 413, an answer Node closes over HTTP/1.0 for want of a length, a drop and
  HTTP's own 400 among them. Node's parser hands such a request on, and the transport drew its
  connection or the gateway served its route, its answer never written. Over HTTP/1, each now serves
  a request once Node gives its answer the socket, the answers before it ended.
- The TypeScript HTTP transport and gateway destroy a socket that holds more than 32 requests
  unserved, pipelined behind an answer under way or behind one that closes its connection. Node's
  parser reads on while those answers write nothing, so one socket, unauthenticated, behind a held
  listen or a stream, queued requests until the process ran out of heap; the C# and Rust sides stop
  reading such a connection, and a twin on every side holds the bound.
- The TypeScript HTTP transport and gateway refuse 400 unmarked, and close, a request that carries a
  `Content-Length` beside a `Transfer-Encoding` on a server built with `insecureHTTPParser` or a
  process run with `--insecure-http-parser`. Node's parser hands such a request on, and they served
  it by its `Transfer-Encoding` and kept its connection, so a request smuggled behind its chunked
  body was served too (RFC 9112 §6.1); they refuse it themselves, as their WebSocket judgement does.
- The C# gateway closes, in stages, the connection of a refusal of its own of a request that
  declares a body: it kept it, and Kestrel read the refused body on with no bound, a declared 413's
  among it, then reset the connection 6 to 7 seconds later, no `connection: close` telling its
  client to stop. Every answer it writes before its body is whole, a 413 by count, a 408 and a 503
  on the body budget among them, is flushed, then what still comes is read and dropped until its
  client closes or 2 seconds pass, as its transport does, where its completion left Kestrel to read
  a body on and reset it.
- The C# HTTP transport closes the socket of an answer written before its body is whole once its 2
  seconds of reading on pass, its client still sending, as its gateway does: it stopped reading and
  left Kestrel to read a chunked body on, then reset the connection about 8 seconds after the
  answer. Kestrel's connection has no half-close, and a shutdown of its socket races the answer
  Kestrel still sends, so the C# side ends such a socket's write side with its close rather than
  first, a row of the support matrix. New twins hold a refusal of a chunked body still coming, read
  whole by its client as it goes on sending, on every side.
- The TypeScript gateway keeps the connection of a refusal of a request that declares no body,
  wherever the request stands on its socket: it closed one that came first, judging by whether
  Node's parser had reached the request's end.
- The TypeScript HTTP transport and gateway write their own answer to a request that carries
  `Connection: close` when bytes come behind it: Node's parser refused those bytes and wrote a bare
  400 in place of the answer, its request already handed on. The answer under way now ends, and
  Node closes the connection behind it.
- The TypeScript HTTP transport and gateway keep an HTTP/1.0 connection kept alive behind an answer
  of no body, as the C# and Rust sides do: the transport writes `content-length: 0` on an empty
  answer (RFC 9110 §8.6), where Node closed it over HTTP/1.0 and framed it in chunks over HTTP/1.1,
  and both write `connection: keep-alive` on a 204, a 304 or a HEAD's answer, which carries no
  length.
- The Rust side gives an answer to an HTTP/1.0 request whose body has no length version 1.0 and
  `connection: close`, as the TypeScript and C# sides write it, where hyper wrote
  `connection: keep-alive` before delimiting the body by its close.
- `tools/flow.mjs finish` says what is left when a process still holds a worktree it removes: the
  branch merged, pushed and deleted on `origin`, then the folder, `git worktree prune` and
  `git branch -d` to do by hand, rather than an `EPERM` alone.
- The C# WebSocket server tells the close of a connection it paused and its own heartbeat dropped
  at once, while still paused, as the TypeScript and Rust sides do (spec 15.3, 15.12). Its
  request's abort tells the connection's read gate that its socket ended, so a peer's FIN or a reset
  ends a paused connection as soon, what it held dropped with it; one not paused reads on and drops
  nothing. A pause also holds against a read already waiting on the socket, each read of the
  upgrade's stream passing the gate: a paused connection reads nothing more of its peer, whose
  pongs no longer keep it open.
- The C# WebSocket client does the same with a connection its router paused (spec 15.3, 15.12):
  the stream its upgrade's answer carries is read through the connection's read gate, so a read
  already waiting reads nothing more of its server, pongs among it, and its heartbeat drops a
  connection paused past about twice `heartbeat`, its close told at once, while still paused, as
  the TypeScript and Rust clients do.
- The C# WebSocket client tells what its socket throws as it drops a server that never answered its
  disconnect within its close timeout as the connection's error, then its close, unclean (spec
  15.1), as it does for a drop after its answer to the server's close, rather than its close as the
  disconnect asked, what the socket threw dropped.
- The Rust WebSocket client and server tell the close of a connection they paused at once when its
  peer ends it by a FIN or a reset, while still paused, as the TypeScript and C# sides do (spec
  15.3, 15.12), rather than on its resume or when their heartbeat drops it. The paused connection
  peeks one byte of its TCP socket, which reads nothing of it; an end behind bytes that wait is met
  once resumed.
- A report, an error or a refusal in a side's own words that counts 1 byte says "1 byte", not
  "1 bytes", on every side: past `maximumOutboxBytes`, `maximumHeldEnvelopeBytes`,
  `maximumEnvelopePartsBytes`, a participant's `heldBytesBudget`, `minimumBodyBytesPerSecond`,
  `maximumBodyBytes`, a memory broker's `maximumMessageBytes`, a WebSocket's `maximumMessageBytes`,
  `maximumPayloadBytes`, and an MQTT Maximum Packet Size, its broker's or its own; a parcel's room;
  and the bounds and lengths an envelope, a header, a transfer or a chunk is refused by.
  protovalidate's messages keep their own words. `tools/check-byte-counts.mjs` holds every side to
  it in CI.
- A `Content-Encoding` is read as the list RFC 9110 makes it, its empty elements ignored: an empty
  field, `identity,` or `, identity` sends a body as it is, on every side, at the transport and the
  gateway. `identity` twice is still an encoding.
- Under `bearer-jwt`, a tab after `Bearer`'s spaces is answered 401 `invalid_request`, as one right
  after `Bearer` is, on every gateway, and the token is taken as it stands.
- The TypeScript side's memory broker refuses a `maximumMessageBytes` or a `maximumQueuedMessages`
  under 1, as the C# and Rust sides do.

## [0.15.0] - 2026-11-17

### Added

- `tools/flow.mjs finish`, which finishes a feature branch once CI has passed on its head: merged
  into `develop` with `--no-ff`, `develop` pushed, and the branch on `origin`, its worktree and the
  local branch deleted once CI has passed on the merge; a failure names its jobs and deletes
  nothing, and `--dry-run` makes every check and changes nothing.
- `tools/check-citations.mjs` holds each language cell of the support matrix's differences to a
  citation or a word of its legend, "not tested", "not probed", "not available" or "no
  counterpart", and fails when more cells of its open rows hold by no test than `UNTESTED_OPEN`,
  47; the legend defines the four words, and the 32 cells that said none of them say what holds.
- `tools/check-twins.mjs`, in CI's Commits job, with `tools/twins.tsv`: every TypeScript and C# test
  is played on the Rust side under its title's key, or a row gives its class and why, a folder's
  row leaving out a program in one language no other side has; `--write` adds a `pending` row for
  a new one, which fails until a reader classifies it.
- `spec/metrics.json` plays the six paths the companion's 0.10.0 added to its exit tables, and
  `spec/conversations.json` a result's chunk that does not read (spec 9.6.4; debugging 9.4.8 to
  9.4.10, 9.6.8).
- Two vectors of `spec/vectors.json`'s `headerRefusals` pin 4.4's order on a `CREDENTIAL` block
  that breaks two of its checks: an `OPAQUE` of 15 bytes whose padding is not zero, refused for its
  length, and a `NONE` of 1 byte on a request whose padding is not zero, refused for its scheme.
- `spec/check.py` refuses a `PROCEDURE_FAILED` of the protocol's that a conversation, a transports'
  case or an exit expects with a detail other than the empty one (spec 9.0). The generators give
  that empty detail by default, and the 23 expectations that gave none, in
  `spec/conversations.json`, `spec/transports.json` and `spec/metrics.json`, now pin it.
- `docs/maintaining.md`, the maintainer's guide: each gate with its command and its CI job, the
  order to run them before a push, each workflow of `.claude/workflows/` and the procedure that
  does the same by hand, the everyday chores and the release step by step.

### Changed

- The spec moves to 0.16.0 (`spec-v0.16.0`), its companion, `spec/debugging.md`, to 0.11.0
  (`debugging-v0.11.0`), and the transcoding's companion, `spec/transcoding.md`, to 0.6.0
  (`transcoding-v0.6.0`).
- Spec 7.6 states what binds a failure's detail: the words the spec gives, which every side MUST
  write, and elsewhere the words the conformance files give. The details of 2.3, 9.2's step 5 and
  9.2's step 6 are a MUST, and the comments of `spec/vectors.json` and `spec/conversations.json`
  say a detail they give is compared.
- Spec 4.4 orders a `CREDENTIAL` block's checks, once the header's length holds the block (4.3):
  its scheme, its length, then its padding; 5.2 points to that order.
- Spec 15.3: a side MUST ping a connection silent for `heartbeat`, where its platform can send a
  ping, and drop it once that ping goes unanswered for `heartbeat`. Whether it pings amid traffic,
  and which pong answers, are its platform's: the TypeScript and Rust sides ping every beat and
  take any pong, the C# side pings on silence and takes the one that echoes its data, an open row
  of the support matrix. A page's `WebSocket` sends none, and the server's pings stand for its own.
- Spec 13.4 says how a client reaches a `localhost` name: it judges the name by itself and
  connects it through its platform's resolver (RFC 6761 §6.3); where that resolver sends a name
  under `.localhost` on to its DNS server, an application names the loopback by its address.
- A WebSocket server selects no subprotocol and no extension, whatever its upgrade offers (spec
  15.2, RFC 6455 §4.2.2): the TypeScript server no longer echoes the first offer; a case of
  `spec/transports.json` plays it. A client that offered subprotocols takes a 101 only when its
  `Sec-WebSocket-Protocol` stands in exactly one field line, equal byte for byte to an offer, and
  one that offered none only without the field, an empty one included (spec 15.2; RFC 6455 §4.1,
  §11.3.4; WHATWG WebSockets §2.2): the C# client reads the 101's own lines, the Rust client
  refuses two, and the TypeScript client fails a socket whose `protocol` is none it offered, read
  from an optional `protocol` of `IWebSocketLike`, which Firefox's `WebSocket` opens in a page. Firefox's also goes on over a 101 that names a
  subprotocol when it offered none, a platform row of the support matrix.
- `spec/debugging.md` 3.5 states its two build switches as a constrained profile's (1.2), which no
  side builds, and decision 0013 says the same.
- `spec/debugging.md` 4.1 states how a trace's duration is read: the difference taken in
  nanoseconds, rounded to a whole one, then its fraction of a millisecond dropped, as 11.1 reads
  one; the companion's next version is a minor.
- `spec/debugging.md` 6.7 names `holds a surrogate alone`, a word holding a surrogate alone, and
  6.8 refuses a filter given whole in the grammar's names whichever listener it is given to.
- A field sent in more than one field line is read with its lines joined by ", " (spec 15.12, RFC
  9110 §5.3): an `Origin`, a `bead-connection-token` and a `Content-Encoding` at the HTTP transport,
  and a gateway's `origin`, `content-encoding` and three `Sec-Fetch-*` fields (transcoding 5.1,
  10.1). Every side's HTTP transport refuses a `Content-Type` in more than one field line, 415
  `type-refused`, as its gateway does. Cases of `spec/transports.json` and `spec/transcoding.json`
  play them.
- Spec 17.5 states the order of a `json` payload's refusals: the bytes, `not UTF-8` then `a byte
  order mark`; the depth, counted over the whole text before any of it is read, the count free to
  fall below 0; the grammar, of the whole text; then, of `a name twice`, `a surrogate alone` and
  `a number past a double`, the one the text meets first. Every side's reader refuses a payload of
  two faults with the same reason, which 23 payloads of `spec/codecs.json` and two conversations of
  `spec/conversations.json` play. The support matrix's open row on it gives way to one on a
  gateway's body of two faults, whose three readers refuse with the first fault they meet.
- The documents are brought to 0.15.0: the records and the READMEs state what holds and where Bead
  goes, the twins' gate, `tools/flow.mjs finish` and the Rust side's counted call among what holds.
- The guides for teams are brought to 0.15.0, their code built and run again: the C# resolver
  catches a command's `TimeoutException`, the page's call waits on its operator past its 5 s
  default, a client given `protocols` fails its connect by spec 15.2, and the Rust side's gateway
  is among its parts.

### Removed

- `spec/transports.json`'s `brokers.mqtt.sharedSubscriptions`, which no tool read: the Mosquitto
  the cases play against offers shared subscriptions, with no setting to turn them off.

### Fixed

- A detail that counts 1 byte says "1 byte", not "1 bytes", on every side: a credit's or a
  cancel's byte after its header, an opening that holds its whole total, and a payload that goes as
  a transfer.
- A report or an error that counts 1 byte says "1 byte" too, on every side: a message too short
  to be a parcel, what would pass `maximumUnsentBytes` at a broker, a socket or a gateway's
  response, and a message past an AMQP sender's `max-message-size`, which the Rust side has no
  binding for.
- The TypeScript trace reads a call's duration as its metrics do, rounded to the nanosecond first,
  so readings of 0.3 ms and 2.3 ms are told 2 ms, as on the other sides (debugging §4.1).
- The TypeScript and C# sides refuse a debug filter given whole holding a direction, a type or a
  kind its grammar names none of, whichever listener it is given to, and a filter's word holding a
  surrogate alone (debugging §6.7, §6.8).
- The TypeScript WebSocket client given no subprotocol offers none: in a page, Chromium offered
  the subprotocol "undefined", which no server selects, so its connect failed (spec 15.2).
- The Rust side's metrics registry adds a call's end, a notification and a subscription dropped
  with no lookup and no allocation, and a counted call allocates not a byte more than an uncounted
  one, which a gate counts through a counting allocator (debugging §3.3, §3.4).
- The C# side judges a `CREDENTIAL` block's scheme and length before its padding, as section 4.4
  lists them and the other sides do: a block that breaks both is refused in the words of its scheme
  or its length.
- The C# side's `WebSocketTransportClientConnectOptions`, `HttpCallerOptions` and `HttpCallOptions`,
  and the Rust side's `HttpCallerOptions` and `HttpCallOptions`, print whether a credential is set,
  never the credential.
- Under `bearer-jwt`, the TypeScript and Rust gateways take one or more spaces after `Bearer` and
  nothing else, as RFC 6750 §2.1 writes it and the C# side holds: a tab there is answered 401
  `invalid_request`, where it presented its token.
- The Rust side reads those six fields with their lines joined, where it read their first line
  alone: two `Origin` lines, its own first, are refused 403, a connection token in two lines 400,
  and a `Content-Encoding` of `identity` in two lines 415.
- The C# side reads an upgrade's `Origin` and each server's `X-Forwarded-For` with their lines
  joined by ", " (spec 15.12). An empty line is no longer dropped, so an upgrade whose `Origin`
  holds one is refused 403 `origin-refused`. A client behind a trusted proxy that wrote an empty
  line is read where the walk ends.
- The TypeScript side reads those fields from a request's raw lines over HTTP/2 as over HTTP/1.1,
  where Node kept the first line alone of a `Content-Encoding` over HTTP/2.
- The TypeScript side keeps a string's leading U+FEFF in a `proto` payload, as spec 17.9.4 has it
  and the other sides do, on protobuf-es 2.17.0, which its peer range now asks for: `spec/codecs.json`
  excuses it no longer, and the `proto` differential takes the entry as a seed.
- The TypeScript side refuses a `json` payload of two faults past the grammar with the one its text
  meets first, where it checked a name twice last and the leaves in the order its walk popped them.
- The C# side counts a `json` payload's depth before it parses, so `x` then 65 `[` is `nested
  past 64`, and meets a fault past the grammar in its text's order, where it met one as its
  canonical form was written, its names sorted.
- The Rust side reads a `json` payload's grammar whole before any fault past it, so `[11E400` is
  `not JSON`; counts its depth below 0, so `]` then 65 `[` is `not JSON`; and meets a name twice
  at the name that repeats, where it met one as its object closed.

## [0.14.0] - 2026-11-16

### Added

- `tools/check-citations.mjs`, in CI's Commits job: every test the support matrix cites, by its
  file, its class, its method, its function or its title, wherever it stands, is one a side's tests
  declare, an entry a harness names at run time, a case's label or a row of the matrix (decision
  0006).
- beadc's Rust target: each package's service descriptors, catalogue, typed server and client,
  hooks, windows and options, its requests' validators, and the procedures each transport of its
  server takes, beside the messages Buffa writes, through the pinned `protoc-gen-buffa` or an
  application's build through `bead_protobuf_build`; `examples/hello`'s Rust half; the Rust
  interop's descriptors generated (decision 0051).
- The Rust side's validators' runtime in `bead-protobuf`, and the counter of the contract with
  generated code, `GENERATED_CODE_SUPPORTS_VERSION_7` and `_8`; the Rust side plays
  `spec/validations.json`'s verdicts (decisions 0035, 0051).
- The Rust side's HTTP/JSON gateway, the features `transcoding` and `gateway` of its core, and
  protobuf's JSON mapping, the feature `transcoding` of `bead-protobuf`: `HttpGateway` on its own
  listener or mounted by `answer`, `HttpCaller`, `JsonForm` and `HttpBinding`; beadc's Rust target
  writes an output's `bead_http.rs`, its routes, its document and each service's HTTP client, and
  `examples/hello`'s Rust half serves a gateway; it plays `spec/transcoding.json` but the exchange
  of a `#`, its places of `spec/durations.json`, protobuf's conformance suite's JSON through Bead's
  mapping, and the interop runs both ways over its gateway (decision 0052).
- A gateway's `limits`, its exchanges' clients' router limits, on the C# side as on the TypeScript
  side (decision 0052).
- A ninth fuzz twin on every side, `json-form`: protobuf's JSON read by Bead's mapping over the
  `Transcoding` service's messages; what reads is written, what was written reads, and it writes
  again to the same text, byte for byte (decision 0052).
- Guides for teams that adopt Bead outside its repository, in `docs/guides/`: getting started, from
  an empty folder to a C# server and a TypeScript client in Node and in a page; real-time recipes,
  a `JWT` and admission hooks, reconnection, Prometheus in .NET and Chrome's DevTools; and how Bead
  fits together, beside gRPC-Web, Connect and SignalR. The root README links them after its "At a
  glance".
- The fuzz target `mqtt-websocket-frames` and its seeded mutations, over the Rust side's reader of
  an MQTT 5 WebSocket's frames (decision 0050).
- A TLS client certificate and the authorities a client trusts, `tls`, on every side's WebSocket
  and HTTP transport clients, outside a page; the C# WebSocket client's `Handler`; `spec/pki`, one
  PKI every side's tests read, its keys held to `spec/` and the tests by `spec/check.py`; undici,
  an optional peer dependency of the TypeScript side, by whose own `fetch` its HTTP client presents
  a certificate in Node. Spec 15.39 states it, so the spec's next version is a minor (decision
  0053).
- Spec 15.39 holds a client over TLS to its server's name: under the authorities given or its
  platform's roots, it takes a certificate only where a `dNSName` or an `iPAddress` of its
  subjectAltName names the host its URL names, never its common name (RFC 9525 §6), and under the
  authorities given it checks no revocation; a certificate it refuses fails its connect. Twins on
  every side's WebSocket and HTTP clients and MQTT 5 and AMQP 1.0 adapters play it under two leaves
  `spec/pki` gains, one naming `localhost` alone, one 127.0.0.1 alone (decision 0053).
- The demo's Packages tab plans Rust packages, beadc's third target, and adds a package in each
  language from one row. Each language's server is offered the transports its side has, as the
  support matrix gives them: the Web Worker is the TypeScript side's alone, and AMQP 1.0 is not
  offered in Rust. A Rust gateway's procedure named as a method its HTTP client holds is refused
  on the page in beadc's words.
- The demo's sign-up takes up to 8 guests, each an email. A violation of a guest says its path,
  `guests[1]`. "Break it past the server's bound" raises more violations than
  the server's detail of 1,024 bytes holds, and the page says how many its closing line counts. The
  box that bounds the client's detail to 256 bytes says it bounds the refusals the client writes and
  the details it reads.
- `tools/check-a11y.mjs` holds pages to WCAG 2.2 AA in Chromium: axe's rules of the `wcag2a`,
  `wcag2aa`, `wcag21aa` and `wcag22aa` tags and statuses told by more than colour, in both themes,
  each disclosure and menu open; and, in one theme, the checks axe cannot make, the reflow at
  320 px, the text spacing, the keyboard's order and its focus shown and never under a sticky bar,
  44 px targets on a coarse pointer, the states of tabs, radios and toggles, and motion under
  reduced motion. It serves a folder
  or reads any address; its exceptions, each with its reason, are `tools/a11y-exceptions.json`. CI's
  `typescript` job runs it over the page, the not-found page and every scene of the demo, and the
  demo's and the DevTools panel's tests over the served transports and each view and tab of a call.
  `@axe-core/playwright` 4.14.0 is a dev dependency of the TypeScript side.
- An ended subscription's line in the DevTools panel's Timeline and Waterfall stops on a cap where
  it ended, and the legend's swatch shows it, so an ended line reads apart from an open one.
- `yarn devtools:package`: the DevTools extension's zip for the Chrome Web Store, from an explicit
  list of the build's files, the same bytes for the same commit, its SHA-256 printed; it refuses a
  tree with changes. The extension's name and description are in English and in French.
- The DevTools extension's privacy policy, at beadproto.dev's `/privacy/`, in English and in French,
  linked from the page's footer: what the extension reads, keeps and sends. Its build refuses a key
  of the extension's manifest that the policy does not state.

### Changed

- The spec moves to 0.15.0 (`spec-v0.15.0`), its companion, `spec/debugging.md`, to 0.10.0
  (`debugging-v0.10.0`), and the transcoding's companion, `spec/transcoding.md`, to 0.5.0
  (`transcoding-v0.5.0`).
- Bead's page and its demo are served at their own domain, https://beadproto.dev/, the demo at
  `/playground/`, each old path under francisdesjardins.ca/bead/ sent there by a 301; `site/deploy.mjs`
  ships both to a Cloudflare Worker that serves files alone, under a Content-Security-Policy, and
  Bead's mark, Baily's beads at the Moon's edge, is the page's and the demo's icon and the mark
  beside the name in their top bars, and the DevTools extension's, its panel's tab `Bead ⦿`; the
  page's footer names its author.
- **Breaking:** `bead_protobuf::ProtoCodec::new` returns a `Result`, refusing a message whose
  repeated or map field of a closed enum its generator left closed; `bead-protobuf` requires
  Buffa's crates exactly (decision 0051).
- The support matrix and the records correct what they state: the Rust side's HTTP client comes
  with its gateway (decision 0044); two more rows of the matrix's differences name where the sides
  part in shipped code: an MQTT 5 AUTH no CONNECT asked for, and a DISCONNECT from a broker that
  keeps its connection open; and an MQTT 5 acknowledgement no request awaits is named in the cells
  of its two rows (decisions 0041, 0050).
- The page's table of the three implementations is drawn from data and held to the support matrix
  by its build: each row of the matrix's Features and Transports in one part of the table or listed
  as off the page, a part ahead said in a side's cell by the token `` ahead: `<stage>` ``, an open
  row of the differences, and each cell of the table what its rows say; its Rust cell for the wire
  names AMQP 1.0's messages, ahead with that binding, and the matrix's service layer names the Rust
  side's service manager over a router of the application's own ahead.
- beadc works in a folder of its own for each run, `beadc/run-<id>` under the system's temporary
  folder, where it worked under the project's `.beadc/`: buf builds a copy of the roots' `.proto`
  files there, and runs at once against one `--against` folder no longer fail on each other's work
  areas. An area holds its process's pid and start time, and goes as the run ends, by SIGINT,
  SIGTERM or Ctrl+C too; each run first sweeps the areas of runs gone, and `beadc clean` sweeps
  them on demand, `--all` those without a marker too. A project's `.beadc/` holds the editor's
  copy alone, and `beadc --help` prints the usage.
- beadc judges in its model, `builder/src/model/check-rust.ts`, a Rust gateway's procedure whose
  method its HTTP client holds already. A page that plans an output can run it as the Rust target
  does, and the target's refusal reads the same.
- The support matrix names each test it cites as its side declares it: a title cut where its test
  goes on, a renamed Rust function and a C# method's last word among them.
- `spec/transcoding.md` refuses a body read before the gateway took its request, by the server
  it is mounted on: 500, a failure of its own reported on its `error`, its call never made (7.5,
  7.6, 10.1). Every gateway makes the change, so the companion's next version is a minor
  (decision 0037).
- Over MQTT 5, every side judges each PUBACK, SUBACK and UNSUBACK alike, whether or not a request
  awaits it. A Reason Code of 0x80 or more refuses its request, its link kept, whether or not its
  packet's table names it, as MQTT 5 gives every such code (§2.4, §4.13.2): a PUBACK of 0x95, which
  Mosquitto 2.1.2 sends past its `message_size_limit`, refuses that publication on the TypeScript
  side too, which lost its link on it. A Reason Code under 0x80 its table does not name, or a SUBACK
  or an UNSUBACK whose count of codes is not one, is a packet the client cannot read: the link
  closes, no DISCONNECT, in every phase, where the C# and Rust sides refused it, or took such a
  PUBACK, and kept the link, and the TypeScript side let a subscription go on an UNSUBACK of no
  code. A packet the client cannot read ends the adapter's stop with no DISCONNECT on every side,
  where the TypeScript side read on to its DISCONNECT. Spec 15.26 to 15.29 say so, with when a
  PUBLISH of QoS 0 is taken, once written, and that a subscription or a publication given up once
  its packet may have gone loses its link; `spec/vectors.json` gains `mqttAcknowledgementCodes`.
  Every side's MQTT 5 adapter changes, so the spec's next version is a minor (decision 0041).
- Spec 15.25: over a WebSocket, an MQTT 5 participant reads each binary message as one stream of
  packets as its frames come, with no bound on a message of its own, and its upgrade offers no
  extension; 15.29 judges a packet past its bound as the bytes holding its length come, or once its
  message is whole on a platform that hands one on only so. A text message closes the link
  ([MQTT-6.0.0-1]), the TypeScript and C# sides an open row of `docs/support.md`.
- The Rust side's MQTT 5 link reads its WebSocket's frames itself: its upgrade judged as RFC 6455
  §4.1 has a client judge one, `Connection` read as a list of tokens, each binary frame's payload
  handed to its packet reader as it comes, so a message of several packets is read whatever its
  size, a packet past its Maximum Packet Size is judged at its Remaining Length, and nothing is
  reserved at a frame's head; a ping is answered with its pong and a close with a close (spec
  15.25, 15.29; decision 0050).
- Spec 15.3: a text message that is no UTF-8 fails its WebSocket with 1007 (RFC 6455 §8.1, §7.4.1),
  and never reaches its router; a page's `WebSocket` fails it as its browser does.
  `spec/transports.json` plays it over a WebSocket, every side; the spec's next version is a minor.
- `spec/transcoding.json`'s exchange of a `#` is two, the `#` and `%23` apart, and an exchange
  names the rows that excuse a side from it, as a case of `spec/transports.json` does; every player
  skips the one that excuses its own (decision 0052).
- `spec/transcoding.md` has a `HEAD` that would open a stream answered as its `GET` begins, then
  ended at its head, its subscription with it, where both gateways held it while it lasted (8.1),
  the fixture's `watch` gaining a `get` rule, `/v1/watch`, to pin it (decision 0052).
- `spec/transcoding.md` takes a navigation from another site only as a `GET` that no `object` or
  `embed` makes, web.dev's resource isolation policy whole, where the TypeScript side refused a
  `HEAD` one but to the document and the C# side took it (10.1) (decision 0052).
- Decision 0044 no longer names crates for the Rust side's gateway: it is a feature of the core,
  its JSON mapping a feature of `bead-protobuf` (decision 0052).
- Spec 15.26: an MQTT 5 link's Keep Alive in force is the shorter of its CONNECT's and its
  CONNACK's Server Keep Alive, its CONNECT's under 0, and a PINGREQ whose PINGRESP has not come
  within half of it loses its link, on every side. The Rust side keeps its own under a Server Keep
  Alive of 0 and no longer takes a longer one, and waits half its Keep Alive for a PINGRESP; the
  TypeScript side keeps its own under a longer one; the C# side loses its link once a PINGREQ
  under a shorter one has no PINGRESP. The matrix's row of a Server Keep Alive of 0, or longer
  than a side's own, closes (decision 0041).
- A transfer received is admitted to `bufferedBytesBudget` by its whole total, in the order the
  openings came on any connection. An opening the budget left cannot hold waits for it, holding
  none of it, and is refused `CAPACITY_EXCEEDED` once half of `transferInactivityTimeout` passed:
  a request's, or a result's, which ends its call. Transfers no longer hold the budget between
  them until each ends `TRANSFER_STALLED`, and the credit that admits one sets its inactivity going
  (spec 8.2, 12.2, 12.3, 12.4, 12.8, 12.10; decision 0001).
- A transfer's opening carries exactly the bytes its sender places in it, `chunkBytes` less its
  header, or is answered `CHUNK_INVALID` (spec 12.3; decision 0001).
- The receiving transfers' gauges: `reservedBytes` holds what `bufferedBytes` held, under the
  budget's ceiling; `bufferedBytes` counts the bytes received and held; `waitingTransfers` is new.
- **Breaking:** the broker adapters' `tls` is the same type on every side, `ITlsOptions` and
  `TlsOptions`, its members `authorities`, `certificate` and `key`, PEM text: the TypeScript
  side's `ca` and `cert` are renamed, and its members take a `string` alone; a password is taken
  beside a `tls` that names authorities alone, on every side, and a `tls` over a URL that is not
  TLS is refused in the same words, authorities alone among it; the Rust side's `ClientConfig` is a
  client's `client_config`, the gateway caller's among them, and its MQTT 5 adapter takes none
  (decision 0053).
- `tools/check-names.mjs` holds a rendering to the records its rule names, each of which writes the
  rule's tag. It reads a C# static class of constants as one name and as its members, placed by one
  or the other. It keys a Rust module's item with its module, and a C# static member's bare member
  only where it has two words or more (decision 0047).
- **Breaking:** the Rust side's `check_records` is `check_proto_records`, the other sides'
  `checkProtoRecords` and `ProtoRecords.Check` (decisions 0044, 0047).
- A result, whole or an opening, past `chunkBytes` ends its call `ENVELOPE_TOO_LARGE`, and is
  cancelled, as a request past it is answered: a whole one was taken, an opening refused
  `CHUNK_INVALID`. 12.2 says a chunk is held to `chunkBytes` within its transfer, and one for no
  transfer judged as 12.9's table says, as every side does; step 2's detail names a request or a
  result whenever `chunkBytes` held it. A server that joins HTTP with another transport, its
  `chunkBytes` its own, refuses an HTTP client's answer to its command past it, as it refuses that
  client's request (decisions 0001, 0033).
- Bead's page, its demo and its not-found page stand on one skin, `tokens.skin.css`, over
  penumbra's two sheets and Bead's overrides of them, which add a control's least size on a phone
  and the size of a block of code. The page and the not-found page inline the whole stack, the
  latter built into `site/dist/404.html`. The demo's dark scheme takes every one of penumbra's dark
  values, and a block of code reads at 13 px on the page and on the demo.
- The demo sets its text in the page's faces, Geist, Geist Mono and Newsreader, which the skin
  declares once for the three surfaces. It takes the theme the page keeps before its first paint,
  and a toggle in its bar switches it and keeps the choice for both. One script,
  `penumbra/theme.js`, holds the theme for the page and the demo.
- Bead's page, its demo and its not-found page share one top bar, `penumbra/chrome.css`: Bead's mark
  and name, a link to the other surface, the language where there are two and the theme, fixed and
  56 px tall at every width, on one line, each tool 44 px. The demo's transport, connection,
  identity and wire leave it for a strip of the demo's own under it, sticky on a desktop, one
  compact row on a phone whose chip opens the other transports and whose light opens the
  connection's sentence and the identity. The demo's scene tabs stay under the bar as the page
  scrolls, on a screen 700 px tall or more, their end faded while the list runs on. CI's `site` job
  holds the page and the not-found page to their layout from 320 to 1440 px, `site/layout.mjs`.
- The page colours its code by the demo's scanner, `demo/highlight.ts`, and its blocks read as they
  did. TypeScript, `.proto`, TOML and the shell share one set of keywords; C# and Rust have their
  own. A Rust lifetime stays plain. The colours of code join Bead's skin, each at 4.5:1 or more on
  a card and on an inset in both themes.
- The demo's Code view reads `examples/hello` in TypeScript, C# and Rust, one file at a time: the
  role a tab, the language a segmented control beside it, each choice keeping the other, and the
  language kept for the next visit. Its code is coloured as the page colours it. On a phone the
  file runs down the page, and the demo counts what crossed on the wire's sheet, whose bar stays in
  view.
- The DevTools panel's Timeline draws a call a row, as the Calls list draws its rows, in its
  typography, each status an icon with its name. A click or Enter on a row opens the call's detail in Calls,
  and ↑ and ↓ move through the rows. The span dragged across the axis also narrows it, and "Show
  every call" gives the whole back. The Timeline and the Waterfall draw a call by one track, its
  places percentages, so a resized panel redraws nothing. A call too short for a bar of 6 px is an
  instant, a diamond on its start, and the ticks and rings within one percent of the track are
  drawn once.
- The DevTools panel's Broker view lists a participant's parcels newest first, as the Calls list
  does, a new parcel appearing at the top.
- The demo labels only what a reader acts on, a field or a control, in sentence case and the
  body's face; a label that repeated its card's heading is gone, and nothing reads as an eyebrow.
  A card is a scene's primary unit, what it holds flat: the Server view is one card, its four
  figures one strip in Geist Mono, two by two on a phone. On a phone a package's Remove sits on its
  language's row, and the blueprint's buttons form a grid. A focus the page scrolls to stops below
  its sticky scene tabs, where it could sit under them. The DevTools panel's Broker table fits
  its pane at 1280 px, its parts cut where they run long and whole in the row's detail, and the
  Timeline lists its calls newest first, row for row as the Calls list does.
- The documents are brought to 0.14.0: the records, the READMEs and the support matrix state what
  holds and where Bead goes, the Rust side's gateway and beadc target among what holds.

### Removed

- **Breaking:** C#'s `MqttBrokerTlsOptions` and `AmqpBrokerTlsOptions`, whose adapters take
  `TlsOptions` (decision 0053).
- **Breaking:** the public required walk, C#'s `ProtoRequired.Check` and Rust's `check_required`.
  The walk is internal on every side, as the TypeScript side's is, and each codec still runs it on a
  read and a write (decision 0047).

### Fixed

- beadc refuses an `openapi.problemTypes` that is not of printable ASCII, as RFC 3986 spells a URI:
  a control character or a lone surrogate passed, and each language's target wrote it otherwise,
  the C# side keeping a lone surrogate the others turned into U+FFFD.
- The TypeScript side's WebSocket client opens on a 101 its server wrote with a close, as RFC 6455
  §4.1 and the C# and Rust sides do: its connect resolves, what came before the close is heard
  after it, and its close is told once, where the connect failed after the message was heard. A
  dispose as it opened fails the connect in the dispose's words, and a reconnection that a close
  listener began then keeps its socket. A reconnection's attempt whose socket closes before its
  connect ends now counts as reconnected, its close told once, as on the other sides, where it
  failed and the reconnection tried again.
- The C# side's WebSocket server gives a connection's place back before it tells its close, as the
  TypeScript side's does: a client that came again on that close could still meet 503 busy.
- The TypeScript side's WebSocket server and client guard a socket's `terminate`, which a
  `WebSocketServer` or a `WebSocket` the application gives may throw: at a close timeout, after a
  close that throws, at a bound's drop and at a heartbeat's. What it throws is the connection's
  error, unless it had one; the connection is ended and its close told, and a close resolves and a
  stop ends, where it escaped and left the connection open. The server gives the connection's place
  back before its close is told and ends its TCP connection, and what a close throws is the
  connection's error too. A refused upgrade whose `terminate` throws fails its connect, what it
  threw the cause.
- The C# side's WebSocket connection guards its socket's `Abort`: what it throws is the
  connection's error, unless it had one, its read is cancelled, and its close is told, where a close
  a stop awaits threw at its close timeout.
- The Rust side's session request's debug text leaves out its transport credential and whether
  one was carried, keeping the connection and the request header.
- The Rust side's JSON codec keeps its parser's refusal as the cause of a `not JSON` refusal,
  alongside its reason, as the TypeScript and C# sides do.
- Rust's `json` payload codecs normalize `-0` to `0` at every depth on read, including typed
  payloads, as the TypeScript and C# sides do.
- WCAG 2.2 AA on Bead's page, its demo and the DevTools panel: a link's code and a green outcome on
  its wash reach 4.5:1, the page's tables and its header's words, which scroll sideways on a phone,
  take the keyboard's focus, and the focus on a phone is scrolled to above the demo's folded wire.
  The panel's controls are 24 px tall or more, and its Calls and Envelopes switch is a radio group,
  chosen by the arrow keys.
- The DevTools panel's selects centre their selected text on their row, where it sat at the top.
  Its footer and its Calls list count one subscription or one record in the singular, and the
  Broker view's labels and its recorded fields' heading read as the rest of the panel.
- The DevTools extension reads `runtime.lastError` as each of its ports closes, where Chrome
  reported it unchecked as a page went into the back/forward cache, and the bridge closes its port
  while the page sits there and opens another once it is shown again, where it scheduled a
  reconnection from the cached page.
- On a phone, the page keeps a name of code in a table whole, as REQUEST, where it split inside the
  word, and the demo's wire, opened as a sheet, lies over its scene tabs.
- The TypeScript side tells the `tx` step of a call made within a notification's callback once
  its router drew its id, and names it, as debugging 4.4 states and the C# and Rust sides do: it
  told it with no id, and the DevTools panel showed that call twice, once never answered.
- The C# MQTT adapter names a refusing CONNACK by its code and MQTT 5 name, such as
  `0x86, Bad User Name or Password`; a code outside the CONNACK table has its value alone.
- A gateway mounted behind what reads a request's body, a framework's body parser or a
  middleware, answers 500 and reports it, never calling with what was left: the TypeScript side
  answered nothing, or 408 `too-slow`, and the C# side called with the bytes left or answered 400.
  The C# side reads a body its server buffered from its start, and the TypeScript side reads at
  once a body that came empty and ended before it (decision 0037). A reader that read the body
  and put it back is refused alike, where the gateway answered before: a stream's `unshift` on the
  TypeScript side, a middleware's examining read on the C# side; mount the gateway before it.
- The TypeScript side's MQTT 5 link over a WebSocket in Node bounds a message by 100 MiB, or by its
  `maximumPacketSize` where larger, so no packet within its bound is refused, and offers no
  permessage-deflate (spec 15.25).
- The Rust side's WebSocket, server and client, fails a text message that is no UTF-8 with 1007,
  as spec 15.3 says and the other sides do, where it sent 1002; a close whose reason is no UTF-8
  alike, since tungstenite raises one error for both.
- The Rust side's router ends a call whose timer its clock cannot arm before its request goes with
  nothing sent, no cancel and no call id reserved, as the TypeScript and C# sides end it, where it
  cancelled a request its peer never saw.
- The C# MQTT adapter's stop sends no DISCONNECT once MQTTnet failed an UNSUBSCRIBE of its let-go
  with its link, a packet it cannot decode among what came, as spec 15.29 states and the other
  sides do: MQTTnet fails what awaits before it says the link disconnected, and in that moment the
  stop read it connected and sent one.
- The C# MQTT adapter hands nothing on of a link once its down was told: a PUBLISH MQTTnet
  dispatched as the link ended could reach the participant after its down, which the TypeScript
  and Rust sides never hand on; it is dropped, as theirs is.
- The C# MQTT adapter's stop sends no DISCONNECT once its client's reads ended, a packet MQTTnet
  cannot decode among them, in its drain as in its let-go (spec 15.29): MQTTnet says its link
  connected a moment past that end, and a stop that held no filter read it so and sent one.
- The TypeScript side's gateway reports a host's response write that throws, once, and destroys
  its response, as transcoding 7.6 states: on a stream, that write left a rejection unhandled,
  every write after it rejected, and the response stayed open until its close. A write whose
  callback fails, its client gone, destroys its response too, and is still not reported.
- The C# side's gateway reports a stream's write that throws, once, and aborts its exchange, as it
  does a document's: the stream stayed open, its writes after it attempted, and nothing reported.
- The TypeScript side's gateway catches what its host throws as its listener answers, a refusal's
  `writeHead` or `setHeader` among it, as the C# side does: reported once, answered 500 while its
  head is unsent, its response destroyed otherwise or when that 500 throws too. The throw reached
  Node's `request` emit uncaught, and a 500 that threw after a failed call left a rejection
  unhandled.
- The C# side's gateway answers what no gate foresaw with a 500 that carries none of the fields set
  before it, a refusal's mark among them, and aborts its exchange when its head already went or
  that 500 throws too: the 500 kept the mark, and a 500 that threw reached its host.
- The TypeScript side closes no connection refused twice `maximumAnsweringCalls` requests in a row
  once its router was disposed before that close came due, as the C# side does: it asked its
  transport to close the connection, and reported what that close rejected with.
- The Rust side closes no connection refused twice `maximumAnsweringCalls` requests in a row once
  its router was disposed before that close came due, as the C# side does: it asked its transport
  to close the connection.
- The Rust side reads its monotonic clock at the end of each counted call a closing connection
  answered, as the TypeScript and C# sides do: those calls shared one reading, short of the two
  readings a counted call takes (debugging 3.3).
- The C# side's MQTT 5 adapter judges its broker by the authorities it is given over `wss` as over
  `mqtts`, by the same check as its AMQP 1.0 adapter's: MQTTnet's WebSocket channel read none of
  them, and refused a broker they certify. Under them it checks no revocation, as every other side
  and path does, where it checked it over `mqtts`. Both adapters chain their broker's certificate
  through the intermediates it presents, where the AMQP 1.0 adapter refused a broker whose
  intermediate no store of the platform held (decision 0053).
- The TypeScript side's AMQP 1.0 adapter links over `amqps` to an IP address: rhea named the
  address as the TLS server name, which Node refuses, so the link never opened.

### Security

- A call whose resolver, or credential's verifier, outlives it — still running once the call was
  answered or cancelled — keeps a place on its connection until it settles: a request that comes
  while the calls a connection answers and those outlived number twice `maximumAnsweringCalls`
  is answered `CAPACITY_EXCEEDED`, and a connection refused so that many times in a row, nothing
  settling, is closed and the close reported, so a peer that sends a request then its cancel,
  again and again, no longer runs as many resolvers on a connection as it likes, HTTP/2's Rapid
  Reset (CVE-2023-44487) at the layer of calls. A received transfer whose resolver outlives its
  call keeps a place among twice `maximumTransfers`; a resolver whose call ended before its turn
  is handed nothing; a connection that closes tells every resolver still running on it. Each side
  gauges `outlivingResolvers`, `largestTrackedCalls` and `outlivingTransfers`; the interop's
  `slow` takes `heeds` and `answersFirst`; a conversation's step `closed` expects the server's
  close (spec 8.2, 9.2, 9.10, 10.2, 12.2, 12.3; decision 0033).

## [0.13.0] - 2026-11-12

### Added

- The Rust side's MQTT 5 binding, the feature `mqtt` of its core, a client of Bead's own over TCP,
  TLS or a WebSocket: `MqttBrokerAdapter` and its options and defaults; it plays
  `spec/transports.json`'s cases over MQTT 5, `mqttPublishBounds` and its places of
  `spec/durations.json`, and the interop runs both ways over it (decision 0050).
- The demo's Packages tab: a blueprint, the demo's own or one opened, cut into the outputs of
  `beadc.yaml` by the builder's own `cutOf`, `selectionFindingsOf` and `parseConfig`, run in the
  page: what each class holds, the findings `beadc generate` would refuse, the procedures each
  transport takes, the gateway's routes, and the YAML to copy.

### Changed

- The spec moves to 0.14.0 (`spec-v0.14.0`), its companion, `spec/debugging.md`, to 0.9.0
  (`debugging-v0.9.0`), and the transcoding's companion, `spec/transcoding.md`, to 0.4.1
  (`transcoding-v0.4.1`).
- The demo takes francisdesjardins.ca's palette and type, and lays its scenes in one column, Try
  it first, each card's result beside its buttons; the wire, its calls and its envelopes, folds
  into a drawer on a desktop and a sheet on a phone until it is opened.
- Over MQTT 5, a participant judges a received packet against its own Maximum Packet Size as it
  reads the packet's Remaining Length, before its body comes, and closes its network connection
  there, whatever the packet's type: the TypeScript adapter by a guard on MQTT.js's stream and the
  C# adapter by one on MQTTnet's channel, as the Rust side's client does, so its own bound bounds
  what it holds of a packet. Its link is lost where its CONNACK put it up, though the packet came
  in the same read, and its start fails where none did, a CONNACK that refuses or says Maximum QoS
  0 failing it by its own reason whatever comes beside it. It sends no DISCONNECT of 0x95, which
  Mosquitto 2.1.2 answers by deleting its will (spec 15.26, 15.29, decision 0041).
- Over MQTT 5, a start that fails sends no DISCONNECT, on every side: the C# adapter no longer
  sends one of 0x00 on a CONNACK of Maximum QoS 0, which a broker that conforms never gives a
  CONNECT whose will is of QoS 1 ([MQTT-3.2.2-12]). The TypeScript adapter names a CONNACK that
  refuses by its code and its name, `CONNACK 0x86, Bad User Name or Password`, as the Rust side
  does; the C# side gives MQTTnet's name, `BadUserNameOrPassword` (spec 15.26, decision 0041).
- The details gate reads a helper's call by the arguments at the positions that reach its sinks, and
  the whole call where its arguments do not split plainly, so a router's state handed beside a
  reason that stays with the side carries no detail (decision 0006).
- An answer's trace step is told once, after its router settled the answer, on every side: with no
  error, with the refusal, or with the failure its router answered in its place; its duration ends
  with that settling. An answer refused or answered in its place is no longer told twice (debugging
  4.2, decision 0013).
- The support matrix and decisions 0041 and 0049 correct three statements: the Rust side's HTTP
  server bounds an HTTP/2 head by its size alone, 16 KiB as h2 counts it, and no count of its
  fields; the TypeScript side's transport sets no bound on an HTTP/2 session, which its
  application's `createServer` holds; and the sides part on a Server Keep Alive of 0 or longer than
  their own, each a row of the matrix's differences.
- The documents are brought to 0.13.0: the records, the READMEs and the support matrix state what
  holds and where Bead goes, the Rust side's MQTT 5 binding among what holds.

### Removed

- The Rust side's `ResolverError::Failure` and `From<Failure> for ResolverError`: a resolver, an
  admission or a verifier fails with `ResolverError::other`, a `Failure` among what it takes,
  answered `PROCEDURE_FAILED` with no detail and reported as itself, as on every side; a procedure
  answers its own failure through its answerer (spec 9.0, 9.5, decision 0044).

### Fixed

- The Rust side's WebSocket and HTTP servers pause a second on the platform's clock after an
  accept that fails of the process' own, short of descriptors say, the first of a run reported,
  where they accepted again at once and spun a thread; a connection gone before it was taken is
  accepted past at once (decision 0049).
- The Rust side's `WebSocketClient::reconnect` and `HttpClient::reconnect` settle in a task of their
  own, as they are called: a reconnection whose future is dropped no longer leaves a task and its
  watch on the signal given until the client is disposed (decision 0044).
- The Rust side's WebSocket server holds what tungstenite keeps unwritten for a connection to its
  write buffer, the largest message `maximumUnsentBytes` lets go and a control frame: a peer that
  pings on and reads none of its pongs no longer grows it without bound, and a message that finds
  it full drops the connection, reported naming the bound (spec 15.12).
- The Rust and C# WebSocket clients fail a 101 that names an extension they never offered, its
  socket dropped, as the TypeScript side's `ws` does, where they opened on it (RFC 6455 §4.1).
- The Rust side's HTTP server ends an HTTP/2 session that reads no request's head within
  `headersTimeout`, from its handshake or since its last head while it answers nothing, within its
  linger, by GOAWAY once its preface came: a peer that sends no preface, only its SETTINGS, or a
  head never whole, no longer holds its socket without end (spec 15.12).
- The Rust side's WebSocket server judges and adds what waits for a connection's socket at once,
  so senders that cross take no more than `maximumUnsentBytes` between them, and gives it back never
  below none: its gauges no longer read a count wrapped past zero once a connection ended under a
  send (spec 15.12).
- The Rust side's WebSocket connections report a peer's close of a status no end sends, 1005, 1006
  or one under 1000 say, as a protocol error, answered 1002, as `ws` and .NET do, where its close
  was told unclean with no error (RFC 6455 §7.4.1, spec 15.1).
- A Rust WebSocket connection failed with 1009 or 1002 shuts its write side once its close went, so
  a peer that answers and waits on the server's end of TCP ends it, where it waited its close
  timeout (RFC 6455 §7.1.1, spec 15.3).
- A Rust WebSocket or HTTP server dropped idle, without its stop, lets its port go at once, where
  its accepting held it until the next connection came (decision 0049).
- The Rust side's service layer acts as each call is made, its future only waiting (decision
  0044): `Notification::register` subscribes, and `NotificationRegistration::unregister` leaves,
  even when its future is dropped, so an unregistration dropped no longer holds every registration
  after it waiting for good; `Response::result` and `Response::failure` answer and tell their
  trace step once the router settled the answer, whether or not anyone waits on them, as the
  other sides do.
- The Rust side fails a `JWT`'s verification under a key of ES256 whose `x` and `y` name no point
  of P-256: its call answered `PROCEDURE_FAILED` and reported, as on the other sides, where it was
  answered `SESSION_REQUIRED` and had its requester withdraw a credential that holds (spec 9.2, SEC
  1 §3.2.2).
- The Rust side reads a wall clock before 1970 in milliseconds rounded down, as the other sides
  do, where it read 0 or rounded toward 0: an `ELSEWHERE` session's end, a `JWT`'s times, a
  connection's session and a trace's instants judged against that reading (spec 13.10.2, 13.11).
- The Rust side asks a key set once its credential resolver's lock is let go, as the C# side does:
  an ask that blocks in its synchronous part no longer stalls every other call's `JWT` on that lock.
- A session manager whose clock refuses a timer leaves what it held: a new session is not stored
  and the timers prepared for it are stopped, and a timeout set or reset keeps the stored one and its
  running timer, telling nothing, on the TypeScript and C# sides as on the Rust side (decision
  0011).
- A key set's deadline whose timer the clock refuses fails the calls waiting for it with the key
  set's ask failure, the clock's error its cause, and starts no ask: the TypeScript side no longer
  holds every later call of that issuer until its own signal ends it, nor the C# side the calls that
  waited for the deadline, and the Rust side's next call asks at once (spec 13.9.3).
- A result sent as a transfer is told it went only once its transport took every envelope of it,
  and fails with the first refusal its transport gives, whenever it comes: an opening or a chunk
  refused after the last chunk went fails its answer on every side, where the answer resolved and
  the refusal was lost (spec 12.7).
- A connection that closes credits the transfers of other connections that the budget it gives back
  starved, on the Rust side as on the others, which reserved their credit and never sent it, so they
  stalled (spec 12.10).
- An HTTP server or client given limits that ask for a transfer refuses them as it is built on the
  C# side, as on the TypeScript and Rust sides (spec 15.11).
- Over MQTT 5, a link is up as its CONNACK is read, as on the Rust side: a link that ends right
  after its CONNACK, before its start's caller resumes, is lost, its down told once, its start
  succeeding and that CONNACK's Maximum Packet Size bounding what it publishes while it is down,
  where the C# adapter failed its start as lost as it connected, told no down and kept the bound
  of the link before; a DISCONNECT of 0x8E right behind the CONNACK is told as a takeover, which
  the TypeScript adapter told as a plain loss, so its participant fences it; and a stop there sends
  its DISCONNECT of 0x00, on the C# side once MQTTnet says it connected, so no will goes, and the
  TypeScript adapter no longer counts up a link its stop ended (spec 15.21, 15.26, 15.30, decision
  0041).
- The C# MQTT 5 adapter refuses as it is built a URL whose IPv6 address is followed by anything but
  its port, `mqtt://[::1]junk:1884` say, as the other sides do, where it dropped what followed and
  dialled the scheme's port (RFC 3986 §3.2.2).
- Over MQTT 5, the TypeScript adapter loses its link on a packet MQTT.js's parser refuses once its
  CONNACK put it up, its network connection closed with no DISCONNECT and its down told once, as
  the Rust and C# sides do, where its link stayed up and read nothing reliably after it: MQTT.js
  tells such a refusal as its client's `error` and keeps its stream (spec 15.26, 15.29, decision
  0041).
- Over MQTT 5, the C# adapter retires its link on a publication at most once given up once it was
  asked, as the other sides do, where its call waited until its broker read the packet and was
  then taken; and the TypeScript adapter says why its retired link fails what it was asked, what
  it was asked was given up once it may have gone, as the other sides do, where its reason ended
  at its colon (decision 0041).

## [0.12.0] - 2026-11-10

### Added

- The Rust side's service client, `ServiceClient` and `ServiceClientOptions`, the twin of the other
  sides' (decision 0044).
- The Rust side's transport over WebSocket (RFC 6455), client and server, the feature `websocket`
  of its core, with `WebSocketServer` and `WebSocketClient` and the defaults the other sides
  export; it plays `spec/transports.json`'s cases over WebSocket and its places of
  `spec/durations.json` (decision 0049).
- The Rust side's transport over HTTP, client and server, the feature `http` of its core: the
  server on hyper's HTTP/1.1 and its HTTP/2 under TLS, the client on hyper's pooled HTTP/1.1, with
  `HttpServer` and `HttpClient` and the defaults the other sides export; it plays
  `spec/transports.json`'s cases over HTTP and its places of `spec/durations.json` (decision 0049).
- The interop with the Rust side, both ways, over WebSocket and HTTP: the Rust client against the
  TypeScript and C# interop servers, and their clients against the Rust one,
  `bead-interop-server`, in CI's `interop-rust` job (decision 0049).

### Changed

- The spec moves to 0.13.0 (`spec-v0.13.0`), its companion, `spec/debugging.md`, to 0.8.0
  (`debugging-v0.8.0`), and the transcoding's companion, `spec/transcoding.md`, to 0.4.0
  (`transcoding-v0.4.0`).
- **Breaking:** a request's target is read as a page's browser writes it, on every side: `"`, `<`
  or `>` in its path or its query, `^`, `` ` ``, `{` or `}` in its path, or a `#` anywhere in it,
  answered 400 unmarked (RFC 9112 §3, §3.2), `%23` taken; and an absolute-form target's scheme is
  read in any case (RFC 3986 §3.1), but by Kestrel on the C# side; the Rust side's HTTP address, on
  hyper, serves a target cut at its `#` (spec 15.12, transcoding 3.6; decision 0049).
- **Breaking:** the TypeScript side's `REFUSALS` is `HTTP_REFUSALS`.
- **Breaking:** the TypeScript side's `IHTTPPolicyInit` is `IHTTPPolicyOptions`.
- **Breaking:** the C# side's `WebSocketTransportStartOptions` and `HttpTransportStartOptions` are
  one `TransportServerStartOptions`, in `Bead.Core`.
- **Breaking:** on the TypeScript side a WebSocket or HTTP client's connect names its `host` and its
  `port`, as on the C# and Rust sides.
- **Breaking:** on the Rust side a server transport's `start` leaves `ServerTransport`: each server
  starts itself and gives the `TransportServerAddress` it listens at.
- **Breaking:** what a listener of an `error` event throws — a transport's, server or client, a
  router's, a broker participant's or a gateway's — is dropped on every side, the listeners after
  it told: as a connection drops, an HTTP `send` no longer rejects with it, nor the C# side's `Send`
  throws it; over WebSocket it no longer reaches Node's `uncaughtException` or Kestrel; and the Rust
  side's participant no longer tells an error listener's panic to its error listeners (spec 15.1,
  debugging 2.2, 13.9; decision 0023).
- **Breaking:** a call to a client whose transport is not open fails by the transport's state:
  before its open, uninitialized or connecting, by its ready state, counted `error` — on the C#
  side a `ReadyStateException`, new, where a `DisconnectException` counted `closed`, as is its
  transport client's `CloseConnection` unless open; on the Rust side `CallError::ReadyState`, new;
  once its state is a close's, closing, closed or reconnecting, a failed connect's among them, as a
  disconnection, counted `closed`, on the TypeScript and Rust sides as on the C# side (debugging
  9.6, 9.7; decision 0013).
- **Breaking:** the Rust side's WebSocket transports hand a text message to their router, marked by
  `TransportMessage`'s `is_text`, which reports it `ENVELOPE_MALFORMED` with its connection; its
  activity is stamped; its in-memory and broker transports refuse to send one (spec 15.2; decision
  0049).
- Over HTTP, a request's head waits 40 ms for its answer on every side: an answer within them goes
  whole, its head with it and its length in content-length, one write; a request that takes longer
  gets its head then and its answer chunked, as before; one cancelled before its head ends 204 (spec
  15.6, 15.7; decision 0020).
- `spec.md` 15.6 compares a method as it came, a case-sensitive token (RFC 9110 §9.1): `get` is
  no `GET`, and any method the path does not take, an extension method among them, is refused 405,
  its `Allow` naming those it takes, never the 501 of a method a server does not recognize; 15.2's
  step 3 compares alike. `spec/transports.json` adds one case over HTTP, which holds the method's
  place after the path and the origin and an `options` that asks a preflight as none, and one at
  a WebSocket's address, a `head` refused 405 where a `HEAD` is answered 426; the TypeScript side,
  whose parser refuses such a method 400 first, is excused from both; its schema takes a request's
  method as any token, in any case (decision 0026).
- The documents are brought to 0.12.0: the records, the READMEs and the support matrix state what
  holds and where Bead goes. Decision 0049 is accepted.

### Removed

- **Breaking:** `closeAll` from the TypeScript side's transport servers, and `CloseAll` from the C#
  side's HTTP and WebSocket servers: a server that ends its connections stops (spec 15.1; decision
  0049).

### Fixed

- The C# side's HTTP transport server and gateway compare request methods as they came, a
  case-sensitive token (RFC 9110 §9.1), so `get` is refused 405 as any method the path does not
  take.
- The TypeScript side counts a text message against `maximumUntakenBytes` by its UTF-8 bytes, as
  the wire carried it, not by its UTF-16 code units (spec 15.12).
- The C# side's HTTP transport server matches its pathname against the target as it came, as the
  TypeScript side does, where Kestrel's decoded path let `/b%65ad` reach `/bead`; and its gateway
  keeps the query of an absolute-form target that names no path, `http://bead.test?x`.
- A publication over AMQP 1.0 asked as its broker ends its sending session, or detaches its sender,
  goes on another that it begins, on the C# side, where it could be refused with nothing sent
  (spec 15.33).

## [0.11.0] - 2026-11-09

### Added

- One `.proto` gives several packages: an output of `beadc.yaml` holds what its `server`, `client`
  and `gateway` select, by `include` and `exclude` of `Service/procedure` or `Service/*`, by `kind`
  and by `idempotencyLevel`, each class printed over its own selection, and the procedures each
  transport of its server takes, `SERVED_PROCEDURES` and `ServedProcedures`, under three new rules of
  `generate`, `SELECTOR_UNMATCHED`, `SELECTION_EMPTY` and `GATEWAY_EMPTY` (decision 0048).
- A server's transport takes the procedures it is given, `procedures`, and a broker's per name,
  `proceduresByName`, on every side: a request to any other is answered as one to no resolver,
  `SERVICE_UNKNOWN` or `PROCEDURE_UNKNOWN` (spec 9.2, step 5; 9.11), before its credential, its
  admission and its payload, and counts under its procedure's series (debugging 8.3). Nothing new
  goes on the wire.

### Changed

- The spec moves to 0.12.0 (`spec-v0.12.0`), its companion, `spec/debugging.md`, to 0.7.0
  (`debugging-v0.7.0`), and the transcoding's companion, `spec/transcoding.md`, to 0.3.0
  (`transcoding-v0.3.0`).
- Spec 9.2's step 5 states its details, `no service 9` and `no procedure 99 in service 1`, and the
  conversations compare them. Generated code that writes the procedures a server's transports take
  names contract 8.
- A procedure's series in the server families take `SERVICE_UNKNOWN` and `PROCEDURE_UNKNOWN` among
  their codes, 15 of them: a procedure takes 64 series there (debugging 7.6, 7.7).
- The documents are brought to 0.11.0: the records, the spec and its companions in form, the
  READMEs and the support matrix state what holds and where Bead goes. Decision 0048 is accepted.

### Removed

- **Breaking:** `beadc.yaml`'s `http: true` and `httpRuntime`, said by `gateway: {}` and
  `gateway.runtime`.

## [0.10.0] - 2026-11-05

### Added

- The page francisdesjardins.ca serves at `/bead/`, in `site/`: Bead presented in English and in
  French, one document that shows the language the site chooses, in the site's two themes, with its
  diagrams rendered from Mermaid at build time into SVGs that follow both themes. CI's Commits job
  holds the committed page to its build, byte for byte, and each SVG to its source's hash.
- **Breaking:** a router paces each connection's reads by what it has not taken yet, on every side:
  past `maximumUntakenEnvelopes` envelopes (64) or `maximumUntakenBytes` bytes (1 MiB) of one
  connection, its transport hands no more of it, holding in order what it received, until its
  router's turns took them down to half. A broker's participant holds a paused connection's
  envelopes to `maximumHeldEnvelopeBytes` and loses that connection past it; an HTTP server's 429
  `busy` carries `Retry-After: 1`, and an HTTP client sends a non-request refused `busy` again once
  its `Retry-After` passed, until its `exchangeTimeout` from its first send, without end where that
  timeout is never, which `spec/durations.json` plays as the `client` way of
  `httpTransport.exchangeTimeout`. Each transport has a required `pause` and `resume` (spec 15.5,
  15.6, 15.7, 15.12, 15.19, 15.23).
- Two fuzz targets on every side, named alike: `broker-parcel`, a broker's parcel reader (spec
  15.17), and `proto-codecs`, the `proto` codecs over `spec/codecs.proto`'s `Probe` (spec 17.9),
  which wraps what it read before it writes; seeded from `spec/vectors.json`'s parcels and
  `spec/codecs.json`'s `proto` rows, and run ten minutes a target every week.
- Each side's suite reads seeded mutations of the parcels, as it reads the envelope's, the Rust
  side's the envelope's too, the same inputs on every side; the `proto` differential takes
  `spec/codecs.json`'s payloads among its seeds.
- Each side's public surface is pinned, members included, to a list its gate holds: the TypeScript
  package's exports by `tools/check-surface.mjs`, the C# side's by PublicApiAnalyzers'
  `PublicAPI.Shipped.txt` and `PublicAPI.Unshipped.txt`, which `tools/release.mjs prepare` brings up
  to date, and the Rust crates' by `bead-house`.
- Each side's public names are mapped term for term in `tools/names.tsv`, one row a concept, each
  name with its kind. A row gives the same name in each language's case, a rendering a record
  names, one side's own with its reason, or a difference the support matrix holds.
  `tools/check-names.mjs` holds the three sides' surface lists to it.
- `tools/check-durations.mjs`, in CI's Commits job, with `tools/durations.tsv`: every duration an
  application gives a side through its surface is a place and a way of `spec/durations.json`, or a
  row says why none (decision 0014).
- The TypeScript side exports the types of the objects its calls take: `INotifyRequest`,
  `IRouterRequest`, `IUnregisterNotificationOptions`, `IBrokerRefusal`, `IServerSentEvent` and
  `IOwnProblemOptions`.
- Four rows of `spec/codecs.json` read a closed enum's number past 32 bits by its low 32 bits,
  singular and required (spec 17.9.7, 17.9.8).
- The TypeScript side exports `IGauges`, the type its server transports' `gauges()` give,
  `ISessionChange`, a session manager's change, and `INotifier`, the type of a service server's
  `notify` members.
- On the Rust side `REQUEST_DEFAULTS`, `RECONNECT_DEFAULTS` and `METRICS_REGISTRY_DEFAULTS`, the
  defaults Bead declares, as on the TypeScript side; each a `const` of its options struct.
- Gates of the parameter rule: `SurfaceTests` holds each public C# method, constructor and delegate
  to two parameters, then one options record, last, and each public event to two values;
  `tools/check-surface.mjs` refuses an exported TypeScript function's parameter typed as an inline
  object that is not its options; and a ratchet holds, on the C# and Rust sides, the count of the
  tuples of three elements or more a function takes, which may only fall.

### Changed

- The spec moves to 0.11.0 (`spec-v0.11.0`), its companion, `spec/debugging.md`, to 0.6.0
  (`debugging-v0.6.0`), and the transcoding's companion, `spec/transcoding.md`, to 0.2.2
  (`transcoding-v0.2.2`).
- The gates every side shares hold the Rust side: `tools/check-details.mjs` reads its sources, the
  differential reads one corpus through every side's testee, a release reads each side's bench
  comparison in CI, the Rust side's included, and the Rust broker trial plays every case but those
  a row of the matrix excuses it from.
- **Breaking:** `bead::testing::Difference`, with `is_excused` and `LANGUAGE` beside it, in place of
  `bead::testing::durations::Difference`.
- **Breaking:** every side drops a singular closed enum's undeclared number before its library
  reads, as the C# side did. A message the TypeScript or Rust side reads and writes again no longer
  carries it (spec 17.9.8; a row of the support matrix's "Leveled down").
- The `proto` differential writes every field of `Probe`, `needs`, `needs_items`, `shade` and
  `tallies` among them, takes every `spec/codecs.json` `proto` payload but those a `differs` excuses
  as a seed, and draws 12,500 payloads.
- **Breaking:** a `JWT` whose header or claims set holds a number past the largest finite double, or
  nests deeper than 64, is refused at `token` on every side, before its signature is reached, and a
  relay that does not verify reads no `aud` from it (spec 13.8, 17.5; RFC 7493 §2.2).
- The spec and its companions, `spec/debugging.md` and `spec/transcoding.md`, state each rule
  once for every side, a name in its platform's form, and name no language, which `spec/check.py`
  holds; the support matrix names each side's disconnection and cancel, cites the Rust side's
  tests of a duration read in a browser, and says what Buffa does with a field at another wire
  type.
- **Breaking:** a codec that throws other than its refusal, or panics, as it reads a request is
  answered `PROCEDURE_FAILED`, with no detail, and reported, on every side; its refusal — a
  `SyntaxError`, a `FormatException`, a `CodecRefusal` — is still answered `PAYLOAD_UNDECODABLE`
  (spec 9.0, 17.2). An application's codec refuses with its side's type.
- **Breaking:** what an application does with a router from within a listener — a call, a
  notification, a cancel, a dispose — goes behind what that turn sends and in the order its turn
  defers, on every side, where the TypeScript and C# sides ran it at once. A call made before a
  dispose goes, one made after it fails unsent, and the turn a listener disposes in still sends its
  answer (spec 9.0, 9.1).
- A codec's refusal says its reason in spec 17.2's words on every side, its library's own words
  kept in its cause, and a request whose payload does not read is answered `PAYLOAD_UNDECODABLE`
  with that reason as its detail (spec 17.2, `spec/codecs.json`, `spec/conversations.json`).
- **Breaking:** the TypeScript side hands a request to its resolver in a later turn, as the C# side
  does, so the order of answers never turns on whether a resolver answers at once: a later request's
  refusal goes before it (spec 9.2, 15.1).
- An options object marks a setting it cannot be built without as required, at most two and never
  the call's operand, in its language's form on every side — a member without `?`, a `required`
  member, a field its constructor of the required members takes — and is then a required parameter;
  one required in some instantiations alone is a conditional parameter type on the TypeScript side.
- On the TypeScript side a transport client's `connect` takes its options as optional where every
  member is: the worker transport's and the worker client's.
- **Breaking:** the in-memory transport client takes its server at each connect, on every side, as
  every other transport takes where it connects: on the TypeScript side `server` moves from
  `createMemoryTransportClient`'s options to `connect`'s, and a reconnection replays it.
- On the C# side `ServiceServerOptions.Admissions` is no longer `required`: none where no procedure
  names a hook, and its absence where one does is refused as the service is built.
- **Breaking:** a reconnection's delay is a number or a function on every side. On the C# side
  `TransportClientReconnectOptions.Delay` is a `TransportClientReconnectDelay`, built by its
  constructor from a `TimeSpan` or from a `TransportClientReconnectDelayResolver`. A lambda assigned
  to `Delay` is now written `new TransportClientReconnectDelay((previousDelay, attempt) => …)` (spec
  1.4, `spec/durations.json`).
- The C# side's `HttpPolicy.Of` takes its options as optional, as every member of them is.
- **Breaking:** no public item takes or gives a tuple, on any side: what a caller passes or reads is
  named (`SurfaceTests`, `tools/check-surface.mjs`, `bead-house`). On the C# side:
  - `FailureException` takes its cause in `FailureExceptionOptions`;
  - `HttpEvents.EventOf` takes a `ServerSentEvent`;
  - an event's data is `JsonForm.EventDataOf(payload, bytes)` in place of `HttpEvents.DataOf`.
- **Breaking:** a problem of Bead's own takes its detail as a parameter, as a refusal's does:
  `HttpProblems.Own(failure, detail, options?)` on the C# side and `problemOfOwn(own, detail,
  options?)` on the TypeScript side, with the challenge in the options.
- **Breaking:** a client transport's options and a reconnection's delay take one family of names on
  every side, `TransportClient…`. On the C# side:
  - `BrokerConnectOptions`, `HttpConnectOptions`, `MemoryConnectOptions` and
    `WebSocketConnectOptions` become `…TransportClientConnectOptions`;
  - `TransportDisconnectOptions` and `TransportReconnectOptions` become
    `TransportClientDisconnectOptions` and `TransportClientReconnectOptions`;
  - the delegate `TransportReconnectDelay` becomes `TransportClientReconnectDelayResolver`.
- **Breaking:** on the TypeScript side, with that family of names:
  - `TransportClientReconnectDelay` is the delay, a number or a
    `TransportClientReconnectDelayResolver`, which now returns a `number`;
  - `TransportClientReconnectDelayOrDelayResolver` is gone;
  - `maxAttempts` becomes `maximumAttempts`.
- **Breaking:** on the C# side, `ViolationsRead` becomes `ReadViolations`, as on the other sides.
- **Breaking:** a broker participant takes its link's reconnection as a transport client's
  `reconnect` takes it, through the one reconnection loop its side's clients run: on the TypeScript
  side `ITransportClientReconnectOptions`, its `delay` a number or a
  `TransportClientReconnectDelayResolver` and its `tap` told each wait. "No reconnection" is a
  boolean beside it on every side, true by default: `reconnect: false` becomes `reconnects: false`
  on the TypeScript side, and `IsReconnecting` becomes `Reconnects` on the C# side. A participant's
  `maximumAttempts` left out is without end, a transport client's `reconnect`'s 5: on the C# side
  `TransportClientReconnectOptions.MaximumAttempts` is an `int?`, where a participant given a
  `Reconnect` without it gave up after five attempts (spec 15.21; decision 0038).
- **Breaking:** the TypeScript side's mapping of protobuf's JSON is one object made over its
  messages, as the C# side's `JsonForm` is: `createJsonForm(schemas)` gives `read(schema, body)`,
  `write(schema, message)`, `writeField(field, message)` and `eventDataOf(payload, bytes)`, and
  `createHTTPBinding(schemas)` gives `bind(schema, options)`, as the C# side's `HttpBinding`.
  `readMessage`, `readProtoJson`, `writeProtoJson`, `writeFieldJson`, `typeRegistryOf`,
  `readJsonText`, `bindRequest` and `eventDataOf` leave `@francisdesjardins/bead/transcoding`, with
  `IJsonFormOptions`, `ITypeRegistry` and `JsonNode`, and `IBindingOptions` takes no `registry`.
- **Breaking:** a fixed reconnection delay that is not 0 and not from 1 to 2³¹ − 1 ms is refused
  where it is given, on every side: a participant's as it is built, whatever its `reconnects`, and a
  transport client's as `reconnect` is called, after its state guards and before its signal, nothing
  moved, no `reconnect` told and its connection kept. A function's answer is held at each attempt
  (spec 1.4).
- `spec/durations.json` holds an HTTP exchange's timeout as one place,
  `httpTransport.exchangeTimeout`, by two ways, `client` and `server`, where
  `httpTransportServer.exchangeTimeout` was the server's place alone, as 15.12 names that timeout
  for both ends, and a broker participant's reconnection delay as a place of its own,
  `brokerParticipant.reconnectionDelay`, by `function` and `number`, and an HTTP policy's three
  durations by a way of their own, `policy` (decision 0014). The file holds 35 places, by 57 ways.
- **Breaking:** a broker adapter takes its password as a string, or from a provider asked at each
  link's start, two members of one name on every side, as a WebSocket client's credential and its
  provider are (decisions 0032, 0040). On the TypeScript side `password` is a string alone and
  `passwordProvider` takes the function, handed `{ signal }`: `password: () => readPassword()` is
  now written `passwordProvider: () => readPassword()`. On the C# side `PasswordProvider`, shipped
  in 0.8.0, returns a `ValueTask<string>`, as `CredentialProvider` does.
- **Breaking:** a broker adapter is refused as it is built, a programmer's error on every side,
  after its id, URL and TLS checks and in this order, given a password and a provider both, either
  beside a TLS client certificate, neither over AMQP 1.0, or a password that is empty or holds a
  NUL; a provider's answer that is no such password fails its start alike (spec 15.26, 15.33; RFC
  4616 §2).
- **Breaking:** an MQTT 5 link given neither a password nor a client certificate carries its id as
  its User Name, with no Password, on the C# side as on the TypeScript side, where it carried no
  User Name (spec 15.26).
- **Breaking:** a broker adapter's `connectTimeout` bounds its start from its call, the ask of its
  password included, with the CONNACK, or with the OPEN, the sessions and the inbox, on every side,
  where the TypeScript side began it after the ask; `spec/durations.json` names
  `mqttBrokerAdapter.connectTimeout` and `amqpBrokerAdapter.connectTimeout` so (spec 15.30, 15.37).
- A broker adapter's start fails in one set of words on every side: `the link of {id} had no
  password within {N} ms, its connectTimeout`, `the link of {id} stopped as it started`, `the
  password provider failed`, its throw the cause, `the link of {id} had no CONNACK within {N} ms,
  its connectTimeout` and `the link of {id} had no OPEN and no sessions within {N} ms, its
  connectTimeout`.
- **Breaking:** a reconnection of a delay of 0 waits a later task of the platform between two
  attempts, on the TypeScript side `setImmediate`'s, which fake timers installed on the globals
  hold, as they hold its timers: a test that installs them moves its clock to let the next attempt
  go.
- **Breaking:** a broker participant's stop ends its link in place on every side: it closes each
  connection with 1001 and ends its link so that no will goes, what is under way as it is called
  ending with it, and its next start, a server's start over it, or a client's connect or
  reconnection over it links it anew as another incarnation, its transports and their routers kept;
  where it was, its stop was final, and a start after it was refused. Its dispose is final, and a
  call made after it is its application's misuse, refused before anything moves: its start, a
  client's connect or reconnect over it, and its server transport's start. On the TypeScript side
  that misuse is a `ProgrammerError`, where it was a `GenericError`; on the C# side an
  `ObjectDisposedException`, still an `InvalidOperationException`. A client or a server so refused
  keeps its state, where it went Closed and kept its target. On the TypeScript side its DevTools
  announcement is withdrawn as it is disposed, where it was withdrawn as it stopped: a participant
  no longer in use is disposed (spec 15.21; decisions 0003, 0007, 0015).
- **Breaking:** a server transport's dispose, and on the C# side a broker adapter's, is final: it
  stops it, and a start after it is its application's misuse, refused, its state kept, where it
  stopped it and a later start ran it again; on the TypeScript side a `ProgrammerError`, on the C#
  side an `ObjectDisposedException` (decision 0003).
- **Breaking:** a broker client's connect that its adapter refuses as a misuse fails as a connect, a
  `ConnectError` or a `ConnectException` with the misuse as its cause, and its reconnection tries
  again, as the participant's own does: on the TypeScript side it ended at once, and on the C# side
  the misuse came through as it was (spec 15.21).
- **Breaking:** a command takes its options in a record of its own, its connection required:
  `CommandOptions` (`ICommandOptions` on the TypeScript side), a request's options with its
  `connectionHandle` and `closeOnTimeout`, which `RequestOptions` no longer carries; a command's
  bound call is a `BoundCommand<TResponse>` on the C# side (`IBoundCommand`), which `GetCommand`,
  `CommandOf` and a server class's `…Commands` give. The TypeScript side's
  `RequestOptionsParameters` goes and `IRequestOptions` takes no type parameter. C# generated code
  names the contract 7, `GeneratedCode.SupportsVersion7`, which the runtime holds beside 5 and 6.
- **Breaking:** each of a manager's makers belongs to one side. On a client's router these are the
  request and notification makers and the command resolver; on a server's, the command maker and
  the request and notification resolvers, and the notifier among what the last gives. On the other
  side's router each is refused as it is made, before spec 16.10's reasons. A resolver's kind is
  now refused as it is asked for, where it was refused as its callback registered it. Before this
  change, a notification asked for on a server's router was refused at its first registration. A
  resolver of requests or notifications on a client's router answered commands, traced `request`,
  its notifier sending nothing and failing no caller. A resolver of commands on a server's router
  answered requests, traced `command`. A call's step is now typed by its router's side, as its
  metrics are (`spec/debugging.md` 4.1, 8.2). A client router's refusal of a notify says "only a
  server notifies; a client hears notifications".
- **Breaking:** a client's and a server's services are typed by their side, each with its side's
  makers alone, so the other side's maker does not compile, and a server's emit no `dropped`, which
  no server could hear. `IServiceManagerClient` and `IServiceManagerServer` on the TypeScript and C#
  sides, which the one manager implements, and `ServiceManagerClient` and `ServiceManagerServer` on
  the Rust side. `IClient.services` (`IClient.Services`, `Client::services()`) gives a client's;
  `IServer.services` (`IBeadServer<TData>.Services`, `Server<TData>.Services`, the C# transports'
  servers, `Server::services()`) gives a server's, and the C# transports' clients a client's. A
  manager over a router whose side its type does not name (`createServiceManager`,
  `new ServiceManager(IRouterLike)`, `ServiceManager::new(ServiceRouter)`) keeps all six makers, and
  refuses the other side's as it is made.
- **Breaking:** on the Rust side a rule (`Validate<T>`) returns `Result<Judged, Box<dyn Error +
  Send + Sync>>`. A rule that fails to judge returns its error, answered `PROCEDURE_FAILED` and
  reported in its own words, as the other sides report its throw. Its panic is reported `a rule
  panicked: …`, where it was reported as a listener's. At a requester, either fails its call before
  anything goes (spec 18.2).
- **Breaking:** a registration takes `RegistrationOptions` (`IRegistrationOptions`): a timeout, a
  destination and a cancellation, and no credential, which its subscribing call never presented.
- **Breaking:** on the TypeScript side a broker's message says it was kept by its broker as
  `isRetained`, as `IsRetained` and `is_retained` say it on the other sides, where it was
  `retained`. An adapter of an application's own sets `isRetained`; a message that still holds
  `retained`, however it was built, is dropped and reported on the participant's `error`. The
  in-memory broker hands a message on marked retained through `publishRetained(publication)`, as on
  the other sides; `IMemoryBrokerPublication` is gone (spec 15.23).
- **Breaking:** on the TypeScript side a router server's `dropSubscriptions(connectionHandle,
  failure)` takes two parameters, as on the other sides, where it took `{ connectionHandle, failure
  }`, and refuses a handle that is no string.
- **Breaking:** on the C# side a public record of more than two members is a record of `init`
  properties, built by name: `TransportServerRefusal`, its `Reason` and `Status` required,
  `TransportServerClient`, `LayerGauges`, `ServerGauges` and `HealthCheck`; their positional
  constructors and `Deconstruct` are gone. `new TransportServerRefusal(address, authority, origin,
  port, reason, status)` is now written `new TransportServerRefusal { Reason = reason, Status =
  status, Address = address, … }`. A transport's `Connect` and `Start` and the HTTP gateway's
  `Start` take their `CancellationToken` in their options, as a request's options do, where it
  followed them.
- **Breaking:** a session manager's event of a change carries one value on the TypeScript and C#
  sides, the change: `ISessionChange` and `SessionChange<TData, TValue>`, its session, its new
  value and its old, as the Rust side's `SessionEvent` variants carry them. `on('dataChanged',
  (session, newValue, oldValue) => …)` is now written `on('dataChanged', ({ session, newValue,
  oldValue }) => …)`, and `DataChanged += (session, newValue, oldValue) => …` is now written
  `DataChanged += (change) => …`.
- **Breaking:** on the TypeScript side a transport server's `connection` event carries two values,
  what its platform opened the connection with, then its handle:
  `[connection: ITransportServerConnection<Socket, Request>, connectionHandle]`, the socket and the
  request in one record, where it carried the socket, the request and the handle.
- **Breaking:** the TypeScript side names its WebSocket transport `WebSocket`, as the C# side does,
  where it named it `WS`: `createWebSocketClient`, `createWebSocketServer`,
  `createWebSocketTransportClient`, `createWebSocketTransportServer`, their types and options,
  `TRANSPORT_WEBSOCKET` and `WEBSOCKET_REFUSALS`, from `./websocket-client`, `./websocket-server`,
  `./websocket-transport-client` and `./websocket-transport-server`. The transport's type is still
  `'WS'`. A file that imports Bead's `WebSocketServer` type beside `ws`'s class aliases one.
- **Breaking:** a service server gives one handle per procedure on every side, before it is offered:
  on the C# side `NotifierOf` gives a `Notifier<TNotification>`, its options optional, where it gave
  a `Func` that took them, and C# generated code types its notifiers by it, under contract 7: code an
  earlier beadc generated with a notifying procedure is generated again. On the Rust side
  `notifier_of(&descriptor)` and `command_of(&descriptor)` give them, where `notify(&descriptor,
  …)` sent and `command(&descriptor)` refused before the offer; each refuses a descriptor its
  service does not hold, and a command's call before the offer is refused, as on the other sides.
- **Breaking:** on the TypeScript side `failuresOf(serviceId, codes)` takes two parameters, as
  `failures_of` does, where it took `{ codes, serviceId }`; TypeScript generated code names
  contract 7, `GENERATED_CODE_SUPPORTS_VERSION_7`, which the runtime holds beside 5 and 6, and code
  an earlier beadc generated with failures is generated again.
- **Breaking:** a broker adapter's stop settles once its broker let go of each subscription of its
  link, so that a parcel to a stopped participant's inbox, or to a name no other participant
  serves, finds no subscriber, but one a name's queue holds over AMQP 1.0. Over MQTT 5 the stop
  sends, after what it was handed, one UNSUBSCRIBE a filter its link asked or holds, a filter whose
  SUBSCRIBE went with no SUBACK yet among them, and awaits their UNSUBACKs, within the
  `connectTimeout` that bounds the drain, then its DISCONNECT of 0x00 within one of its own; over
  AMQP 1.0 it deletes its inbox through its broker's management before it detaches its receivers
  and closes, the C# side's whole stop within one `ConnectTimeout` of its call, as the TypeScript
  side's is. An adapter of an application's own lets go of its subscriptions at its stop alike
  (spec 15.21, 15.24, 15.26, 15.27, 15.30, 15.33; decisions 0041, 0043).
- **Breaking:** a broker participant's stop lets each name go in its turn, on every side: it hands
  an unsubscription of each name its broker holds or was asked to hold, kept wanted for its next
  link, then closes each connection with 1001 as before; it awaits its broker's word on each before
  its adapter stops, and refuses 503 `busy` an OPEN its broker hands it meanwhile, so that no OPEN
  its broker sent it before it let the name go is acknowledged and lost. Once a name is let go, an
  OPEN to it reaches another member of its group, waits in its queue over AMQP 1.0, or finds no
  subscriber; a connect across a group member's stop may fail 503 `busy` rather than wait. A server
  transport's stop hands its names' unsubscriptions before its CLOSEs. An adapter's unsubscription
  settles within a bound of its own, after what it handed on of that subscription, the MQTT 5
  adapters' within `connectTimeout`, past which it fails, its link kept; a name its broker refuses
  to let go is reported and stays held, told no `names` event. A deployment's MQTT 5 broker keeps
  in flight toward a server's participant up to its Receive Maximum. The companion's 13.5 tells a
  `names` event for each name a stop lets go, before `stopped` (spec 15.18, 15.21, 15.24, 15.27,
  15.30, 15.31; debugging 13.5; decisions 0038, 0040, 0041, 0043).
- The documents are brought to 0.10.0: the records, the spec and its companion in form, the
  READMEs, the support matrix and `CLAUDE.md` state what holds and where Bead goes. Decision 0047,
  "Every side shows one public surface", is split out of 0004, which keeps the conformance files
  and the interop.

### Removed

- **Breaking:** the envelope's codec is internal on every side, as the TypeScript side keeps it: on
  the C# side `EnvelopeCodec`, `Envelope`, `EnvelopePrefix` and `EnvelopeReadOptions` leave the
  public surface. An envelope's headers stay public where an event, a hook or a result carries them.
  With the codec, `Health.Of`, `LayerGauges.Of` and `RouterLimits.WholeEnvelopeOf` leave the C#
  side's surface.
- **Breaking:** on the C# side `CallIds`, `Gauges.Of`, `Gauges.Merge` and
  `FailureException.OfProtocol` leave the public surface, as the TypeScript side keeps them its own;
  a part's gauges are built by their initializer, `new Gauges { Counts = …, ConnectionHandles = …
  }`. On the Rust side `RouterSide::of_call_id`, `RouterSide::peer` and `Gauges::merged` leave the
  crate's surface, and `HELD_BYTES_BUDGET`, `JWT_LEEWAY`, `JWT_LIMIT_BYTES` and `RESERVATION` with
  them; `DEFAULT_TIMEOUT`, `RECONNECT_ATTEMPTS`, `RECONNECT_DELAY` and `MAXIMUM_PROCEDURES` are
  members of `REQUEST_DEFAULTS`, `RECONNECT_DEFAULTS` and `METRICS_REGISTRY_DEFAULTS`.
- **Breaking:** on the TypeScript side the writing of a stream's Server-Sent Events is the HTTP/JSON
  gateway's own, as the C# side keeps it: `createEventStream`, `eventOf`, `EVENT_STREAM_MEDIA_TYPE`,
  `HEARTBEAT_COMMENT`, `IEventSink`, `IEventStream` and `IEventStreamOptions` leave the
  `./transcoding` entry; `IServerSentEvent`, an event a stream writes, stays.

### Fixed

- A `proto` payload whose varint's 10th byte sets a bit past the 64th is refused on every side, as
  no encoding (spec 17.9.1; protobuf's Encoding guide, "Base 128 Varints").
- Bead's `proto` codecs refuse bytes that do not read with their side's refusal, a `SyntaxError` on
  the TypeScript side and a `FormatException` on the C# side, where protobuf-es's `TypeError` or
  `Error` and Google.Protobuf's `InvalidProtocolBufferException` came through.
- A broker connection on the C# side keeps no room for an envelope's parts once its envelope is
  whole or its parts let go, where it kept the largest envelope's for good (spec 15.23).
- The in-memory broker routes a publish made within its own turn behind what its publisher
  published before it, on the C# side (spec 15.24).
- A `proto` writer refuses a value its reader would refuse for its depth, past 100 messages below
  the top one, a map's entry and an unknown group each counting, on every side: a `TypeError`, a
  `FormatException`, a `CodecRefusal` (spec 17.2, 17.9.3). A value deep in its own fields is
  refused before its library writes any of it, so the codec's write no longer overflows the stack;
  one deep through what a reading kept is refused once written. C#'s `ProtoRequired.Check` and
  Rust's `check_required` are bounded alike.
- A broker participant's reconnection ends with a report whatever ends it, its cause carried, in the
  same words on every side, counting the attempts made: on the C# side a delay refused, or a tap
  that throws, ended it unreported, and on the TypeScript side the report carried no cause. On the
  C# side a stop ends it, where it went on and linked again, and its token is read before every
  attempt, the first included (spec 15.21).
- Once a broker participant's reconnection ended, its next start or connect links it anew, where the
  C# side kept it down (spec 15.21).
- A broker adapter's password provider is bounded on every side: one that never answers, or does
  not hear its signal, fails its start at `connectTimeout` or at a stop, its late answer dropped,
  and its signal is aborted once the start ends, where it held its start without end (spec 15.26,
  15.33).
- On the TypeScript side a broker adapter stopped while it asks its password starts again, its
  provider asked anew, where its next start was refused as up already.
- On the TypeScript side an MQTT 5 adapter given a password beside a client certificate failed
  every start; it is refused as it is built.
- **Breaking:** on the TypeScript side an AMQP 1.0 adapter falls to SASL ANONYMOUS no more: given
  neither a password nor a client certificate it is refused as it is built, and a provider's empty
  answer fails its start.
- On the TypeScript side, `httpPolicyOf` holds `bodyGracePeriod`, `headersTimeout` and
  `sendGracePeriod` rounded to the nearest whole millisecond, as spec 1.4 states and the C# side's
  `HttpPolicy.Of` does, where it kept each as given.
- On the TypeScript side, `createEventStream` holds its `heartbeat` as spec 1.4 states, refusing 0,
  a negative value and NaN, where it armed a timer at every turn.
- A reconnection of a delay of 0, a transport client's or a broker participant's, takes a turn of
  its platform between two attempts on every side (spec 1.4). Over an adapter that refused its start
  at once, the TypeScript side's ran on microtasks alone, starving every timer and every I/O, the C#
  side's ran within one turn of its participant's scheduler, and the Rust side's back to back.
- A broker participant's stop ends a link under way, its start's or an attempt of its
  reconnection's: it gives up its adapter's start, awaits it, then ends the link, so that the two
  never overlap and nothing that start linked or subscribed outlives the stop. The start fails, "the
  participant … stopped as it started", its inbox never subscribed, and its reconnection ends with
  no wait told after it; a stop called again settles with the first. On the TypeScript side such a
  start succeeded and the participant called itself linked after its stop; on every side its
  adapter stayed linked and its inbox subscribed (spec 15.21; debugging 13.5).
- A client's reconnection over a broker participant ends as the participant stops, cancelled, at
  once in a wait or once its attempt under way failed, no wait told after it, where it spent all its
  attempts on both sides (spec 15.21).
- A broker participant's stop sends each connection's CLOSE of 1001 before it ends its link, past
  its broker's Receive Maximum or link credit: an MQTT 5 or AMQP 1.0 adapter's stop sends what waits
  on them first, within its connectTimeout, where it failed it unsent, its peer then told nothing
  until its heartbeat; and the participant's next link sends a RESET to each peer whose CLOSE its
  broker did not take (spec 15.21, 15.24).
- A client's connect over a broker participant that waits for its link fails at once as the
  participant stops, stopped as it connected, on every side. On the C# and Rust sides it waited out
  its timeout; on the TypeScript side it waited out the participant's reconnection's delay and
  failed in that reconnection's words, and a connect awaiting the participant's first start failed
  as a `GenericError` (spec 15.21).
- A broker participant's own reconnection ends at once as it stops, in a wait, where it waited out
  its delay; its report says its reconnection was cancelled, the stop its cause, where it said the
  participant was stopped, and on the C# side named a start the stop met (spec 15.21).
- On the C# side, a client's reconnection over a broker participant that stops ends with the stop
  inside its `OperationCanceledException`, where it held the wait's `TaskCanceledException`.
- An answer, or a subscription, given a request header its router never dispatched is refused —
  a `ProgrammerError` on the TypeScript side, an `ArgumentException` on the C# side — and nothing
  goes out. It answered whatever call held that call id: a second answer to an answered call, or one
  after its requester's cancel (spec 9.3, 9.4). Answer with the header the resolver was handed.
- The refusal of a clock other than the one a layer runs on is one sentence on every side: a
  server's sessions given another are named "a server's session manager", where the C# and Rust
  sides named "a server's sessions", and each clock is named "the platform's" or "one of its own",
  where the C# side named "the system's" or the clock's type.

### Security

- On the C# side `MqttBrokerAdapterOptions` and `AmqpBrokerAdapterOptions` write in their string
  whether a password or a provider is set, never the password, which they wrote.

## [0.9.0] - 2026-10-30

### Added

- The trace of a participant's parcels on the TypeScript and C# sides, with guarded listeners,
  incoming verdicts, link and name transitions, reports and no acceptor's half; its own DevTools
  source and a Broker view with pulled levels, column filters and recorded detail.
- Rust, the third language, its core: the envelope's codec, the client and server routers with
  their service, session and notification managers and the service layer, sessions and credentials
  with a JWT's verification, the clock it is given and every duration held as spec 1.4 holds it,
  the trace, the filter and the registry, the in-memory transport, the broker's core over an
  in-memory broker, the joined transport, and the `proto` codec on Buffa, playing every conformance
  file its core reaches; its own toolchain, Rust 1.99.1 and edition 2024, clippy's pedantic, nursery
  and cargo groups and chosen restriction lints denied, a warning an error, unsafe code forbidden,
  and a CI job of its own on Linux and Windows held to its coverage floor of lines and regions
  (decision 0044).

### Changed

- The spec moves to 0.10.0 (`spec-v0.10.0`), its companion, `spec/debugging.md`, to 0.5.0
  (`debugging-v0.5.0`), and the transcoding's companion, `spec/transcoding.md`, to 0.2.1
  (`transcoding-v0.2.1`).
- The DevTools filter covers every view, with hidden counts, a stale-hook notice, and Broker panes
  that keep selection, focus and scroll across readings.
- The builder's image runs Node 26.13.0, Node 26's first LTS release.
- `spec/check.py` holds a side that plays part of the corpus to what its steps and stages name
  ahead, each a row of the support matrix, and fails a row of its differences that has not one cell
  for each column of its header; `tools/coverage-report.mjs` reads LLVM's coverage
  export, and fails a floor on a measure that no report measured; `tools/protobuf-conformance.mjs`
  runs protobuf's conformance suite through the Rust side's codec too, its differential kept to the
  TypeScript and C# sides. The spec's front matter says a side conforms to section 15 for each
  transport it offers.
- The support matrix's row "An id or a revision no C# type holds" is "An id or a revision no typed
  side holds", the Rust side's `u16` and `u32` beside the C# side's `ushort` and `int`.
- The documents are brought to 0.9.0: the records, the spec and its companion in form, the READMEs,
  the support matrix and `CLAUDE.md` state what holds and where Bead goes. Records 0013 and 0015
  name a participant's parcels and its broker participant in their titles; the matrix's row "Parcel
  trace allocations" is "What a parcel allocates for its trace", and its row "A page's DevTools
  hook" is open, the C# and Rust sides' clients coming into a page with their core.

### Fixed

- A broker participant's heartbeat on the C# side reads the time since its ping once, so a timer
  thread held past its heartbeat drops the connection instead of failing its process.
- An AMQP 1.0 management answer whose correlation-id is no string, a ulong or a uuid, is dropped on
  the C# side as on the TypeScript side, its credit given back, and its connection goes on.
- A router is never entered again from its own turn, on the TypeScript and C# sides as on the Rust
  side's core: what a listener it calls hands it back, an envelope received or a connection let go,
  a dispose among them, is taken in a later turn, behind what came before it, and a failed resolver
  or admission is answered `PROCEDURE_FAILED` whatever its report listener submits (spec 9.0).
- An AMQP 1.0 management link whose ATTACH is answered with no source or target is refused on the
  TypeScript side as on the C# side: its DETACH's condition fails the request, and no request goes
  on its pair (AMQP 1.0 §2.6.3, spec 15.33).
- An AMQP 1.0 stop on the C# side fails each publication without an outcome, sent or waiting for
  credit, and each subscription awaiting its ATTACH, its inbox's or a name's, with the stop's error,
  as the TypeScript side does: a publication its library releases as its session ends is never told
  no subscriber (spec 15.33, 15.35).
- An AMQP 1.0 sending link whose ATTACH is answered with no target is refused on the TypeScript side
  as on the C# side: nothing is sent on it, its start fails, and a later one refuses what it held,
  its link kept; on the C# side a start fails at once on either sender's refusal (spec 15.33).
- An AMQP 1.0 publication on the C# side asked as its broker ends the sending session, its END
  answered before AMQPNetLite marks the session ended, goes on the next session, as the TypeScript
  side's does, rather than being refused with nothing sent (spec 15.33).

## [0.8.0] - 2026-10-28

### Added

- A broker as a transport, its core on both sides: a participant's client and server transports
  over a broker's adapter, a connection placed once through a server's name, opened in three legs
  and named by both its ends, its parcels numbered so that a copy never reaches the router and
  nothing overtakes, an envelope sent in parts under its peer's bound, a heartbeat and a will of
  Bead's own, a participant whose link another of its id takes over fenced until it is started
  again, an OPEN and a DATA that carries a credential given a life in their broker where the adapter
  offers one, a server's names served by its broker's word, and the credential a request presents
  carried beside it (spec 15.16 to 15.24, decisions 0038 to 0040).
- MQTT 5 as a broker's first binding, on both sides: an adapter over MQTT.js (an optional peer
  dependency, in Node and in a page over WebSocket) and a `Bead.Transport.Mqtt` package over MQTTnet,
  each a link that keeps no session, authenticated by a password or a client certificate, a parcel
  one PUBLISH of QoS 1 counted to its byte under both ends' Maximum Packet Size and held to its
  broker's Receive Maximum, its PUBACK once taken, 0x10 as no subscriber, a subscription let go once
  its UNSUBACK came under 0x80 and refused on 0x80 or more, and a will of Bead's GONE (spec 15.25 to
  15.31, decision 0041).
- AMQP 1.0 on RabbitMQ 4 as a broker's second binding, on both sides: an adapter over rhea (an
  optional peer dependency, in Node) and a `Bead.Transport.Amqp` package over AMQPNetLite, each link
  one fresh connection whose exclusive inbox, declared through RabbitMQ's management on it, ends with
  it, each served name a provisioned queue its participants consume in turn, a session of its own
  for each name and for what goes to names and to inboxes, a parcel one message of one profile counted
  to its byte under the broker's max-message-size and the participant's own, sent through the root's
  topic exchange, accepted, released as no subscriber or rejected, settled once taken under credit of
  its own, a name's 1 so that its queue hands each member one OPEN at a time, a name let go within
  `connectTimeout` or its link lost, and a life as its header's ttl (spec 15.32 to 15.38, decision
  0043).
- An in-memory broker on both sides, which copies, reorders, drops and overruns as a test asks: the
  broker cases of `spec/transports.json`, both roles, and the conversations play over it.
- `spec/vectors.json`'s `parcels` and `parcelRefusals`, a broker's parcels read and written back and
  the messages refused as parcels; `spec/transports.json`'s 44 broker cases, a client role among
  them; and `spec/durations.json`'s broker places, `brokerParticipant.heartbeat`,
  `brokerTransportServer.acceptTimeout` and `brokerParticipant.bodyGracePeriod`, and the way
  `broker` of `transportClient.connectTimeout`.
- `spec/transports.json`'s 43 cases over MQTT 5, played against Mosquitto 2.1.2 by
  `tools/mqtt-broker.mjs`, a broker of its own per run with a password drawn for it;
  `spec/vectors.json`'s `mqttPublishBounds`; `spec/durations.json`'s `mqttBrokerAdapter.keepAlive`
  and `mqttBrokerAdapter.connectTimeout`; the interop over MQTT 5, both ways, in CI's job `mqtt`.
- `spec/transports.json`'s 39 cases over AMQP 1.0 and its `brokers.amqp`, played against RabbitMQ
  4.4.0 by `tools/amqp-broker.mjs`, a broker of its own per run on the fixture it shares with
  `tools/mqtt-broker.mjs`; `spec/vectors.json`'s `amqpMessages`, the profile written to its every
  byte by the spec's own writer, and `amqpPublishBounds`; `spec/durations.json`'s
  `amqpBrokerAdapter.idleTimeout` and `amqpBrokerAdapter.connectTimeout`; the interop over AMQP 1.0,
  both ways, in CI's job `amqp`.
- The internal demo over MQTT 5, `?transport=mqtt`: its page a client participant over the broker's
  WebSocket, served where a broker is given (`node tools/mqtt-broker.mjs run -- yarn demo`), and
  `yarn test:demo`'s leg over it, which skips, saying so, where none is.
- The DevTools panel followed over MQTT 5: a test of the extension that runs the demo's page over
  the broker and finds its calls, each step and its envelopes in the panel, in CI's job `mqtt`.

### Changed

- The spec moves to 0.9.0 (`spec-v0.9.0`), its companion, `spec/debugging.md`, to 0.4.1
  (`debugging-v0.4.1`), and the transcoding's companion, `spec/transcoding.md`, to 0.2.0
  (`transcoding-v0.2.0`).
- The documents are brought to 0.8.0: the records, the spec and its companions in form alone, the
  READMEs and the matrix; no record moves, the index gathers the broker's records under a theme of
  their own, and Rust as the third language, a payload's rules in CEL, the close code carried on
  `close` and a relay that carries a subscription stay ahead.
- A connection over a broker is placed at its open, and nothing overtakes on it, where decision
  0021 had a request published to its procedure's topic and a cancel overtake it; 15.15, how a
  connect ends, stands under a heading of its own, `### A connect`.
- A WebSocket client asks one credential at a time of each provider by its identity: a different
  provider can answer while an earlier source stays pending; a later attempt using that source
  waits for it to settle within its own bounds, then asks anew.
- A proto message that leaves a required field unset — proto2's `required`, an edition's
  `LEGACY_REQUIRED` — at any depth but inside an `Any`, neither reads nor writes on either side
  (spec 17.9.7, decision 0042). A request is answered `PAYLOAD_UNDECODABLE`, a result fails its
  call, and a value fails before it goes. A gateway refuses one 400 `PAYLOAD_UNDECODABLE` after its
  reading, placed as a violation's field is (transcoding 5.2.4, 7.4). Both sides and every gateway
  must change.
- A closed enum's undeclared number sets nothing on a singular field, on both sides (spec 17.9.8).
- Generated code names `GENERATED_CODE_SUPPORTS_VERSION_6`, `GeneratedCode.SupportsVersion6`, and
  calls `protoCodecOf` / `ProtoCodecs`. The runtimes no longer carry version 4, so code generated
  before this change must be regenerated.
- beadc's document requires each field of `LEGACY_REQUIRED` presence (transcoding 11.4, 11.5,
  11.7). The blueprint marks one `legacyRequired`, under the feature `legacy-required`.
  `HTTP_REQUIRED_UNBOUND` refuses a route no call can satisfy, and `HTTP_PATCH_REQUIRED` warns.
- `spec/codecs.json`'s rows of 17.9.7 and 17.9.8 over `Probe`'s `needs`, `needs_items` and `shade`,
  and `spec/transcoding.json`'s readings, bindings, writings and exchanges of a required field,
  over `spec/transcoding-required.proto`, of edition 2023, and the procedures `require`,
  `getNeeds` and `updateNeeds`.

### Fixed

- Over MQTT 5 on a WebSocket, each side sends every message to its broker as one binary frame, and
  a page cuts its messages to 16 KiB at most, which Chromium sends whole: Mosquitto 2.1.2's WebSocket
  listener frames what it sends amid a fragmented message as a continuation, which ends the link. A
  page's burst keeps its link, the demo's glyph among them.
- A WebSocket connect lets go of its socket on every failure and writes no credential that settles
  in the turn its attempt is disposed or times out.
- A C# WebSocket connect disposed as its credential arrives reports the attempt's end, with
  cancellation and timeout taking precedence, even when its aborted socket fails first.
- A PATCH body naming a field whose proto name holds an underscore before a digit binds on the
  TypeScript side, its derived mask set by proto names (transcoding 4.5).
- `HttpEvents.DataOf`, and an `Any`'s bytes on writing, read as 17.9 reads a payload, its records
  checked and its depth bounded.
- beadc keeps the rules of a body that a variable binds into.
- The C# side's JSON mapping reads and writes a delimited field and a group as the message it
  holds, as the TypeScript side does, where it refused one with `no form for a Group`.
- The C# bench builds whole, `spec/transcoding-required.proto`'s messages compiled beside
  `spec/transcoding.proto`'s, and CI's .NET job builds it.

## [0.7.0] - 2026-10-26

### Added

- Generated HTTP clients on both sides: an output with `http: true` writes a typed
  `<Service>HttpClient` beside its route table, over fetch or HttpClient, calling the default
  routes with Bead's JSON mapping, reading problems as Bead failures and notifications as an
  asynchronous event stream; credentials destined off the machine in the clear fail before
  dispatch, redirects are refused, and a stream never reconnects automatically. Both clients take
  the gateway URL first and optional options last; TypeScript calls procedures directly and reads
  subscriptions through `subscribe<Procedure>`, matching the C# methods.

- The demo answers its sign-up over HTTP and JSON: the internal demo mounts a gateway of beadc's
  route table on its public port, `POST /api/SignUp/signUp` and `/openapi.json`, and the page shows
  the same sign-up as a `curl` and the gateway's answer, a refusal as RFC 9457's problem, written
  by the runtime's own mapping where its server is a Web Worker.
- The demo shows the same service on both sides: `examples/hello`'s resolvers, server and client,
  its TypeScript file beside its C# one, one tab a role, written from the repository's files by
  `demo/make-samples.ts` and held to them by the demo's tests.
- Three more fuzz targets: `jwt`, the JWT verifier, and `ws-handshake`, the WebSocket upgrade's
  judgement, on both sides, seeded from `spec/vectors.json`'s verdicts and `spec/transports.json`'s
  upgrades; `blueprint`, beadc's blueprint reader and its form, from `builder/tools/fuzz/`, seeded
  from the repository's blueprints.
- Payload rules: protovalidate's `buf.validate` rules on a `proto` request, read by beadc into the
  blueprint under the feature `validate` and generated as native validators on both sides; a server
  judges every request before its resolver, a client before it sends when its options say so, and
  `failFast` stops at the first violation (spec 18, decision 0035).
- `PAYLOAD_INVALID` (52): a payload that reads and breaks a rule, its violations in its detail as
  lines of canonical JSON, a cut keeping its whole lines (spec 8.1, 9.5, 18.6).
- beadc builds a pattern's DFA ahead of time, its classes from its own Unicode 17.0.0 tables, and a
  target declares the features it generates.
- `spec/validations.json` and `spec/validations.proto`, written by
  `spec/generators/make_validations.py`, its patterns judged by RE2 itself, `google-re2`, pinned in
  `spec/requirements.txt`, and Unicode's files pinned by `spec/generators/ucd.json`; the interop's
  `checked`, its conversations and its exit; each side's validators of it held to what beadc
  writes by `tools/check-validations.mjs`; and the differential against protovalidate-es, in CI.
- beadc runs buf's `PROTOVALIDATE` lint rule, and refuses a rule it does not compile;
  `beadc breaking`'s `PROCEDURE_RULES_TIGHTENED`.
- The in-memory transport, on both sides: two routers of one process, each envelope whole, once and
  in order in a later turn, a credential and the caller's address beside each request, transfers
  taken (spec 15.13, decision 0036). Each side's conversations play through a pair of it, and the C#
  side's service tests link a server and a client through it.
- A joined server transport, on both sides: one server takes its connections from several
  transports, each handle its own transport's (spec 15.14, decision 0036).
- Each side's bench measures calls in memory, and `exchange.*`: a connection drawn, called once and
  closed, as a gateway draws one per HTTP exchange.
- HTTP/JSON transcoding, on both sides: a gateway that answers each procedure's
  `POST /api/<Service>/<procedure>`, `GET` there for one marked `NO_SIDE_EFFECTS`, and each
  `google.api.http` rule as written, one route a path by the peers' precedence, one Bead connection
  per exchange through the in-memory transport into the application's own server, joined;
  protobuf's JSON mapping read and written by Bead's own mapping, one form on both sides, the binary
  payload its stock library's; failures as `application/problem+json`, a status by where its code
  arose, `PAYLOAD_INVALID` 422 with its violations, a body, a query or a variable its reading
  refuses 400 in the mapping's words, where the request carried it in a `pointer`, a JSON Pointer
  into the body as written that names what holds a key past 64 bytes, or a `parameter`, its name
  cut; a refusal of its own in the companion's words, which `spec/transcoding.json`
  holds, naming its gate or its bound and nothing its request carried, a request of no type to a
  route that takes a body 415 and a body HTTP cannot frame refused as HTTP refuses it; each failure
  it answers 500 or above but `PROCEDURE_FAILED` reported on the gateway's `error`, an error of its
  own answered with its code alone, and none of an exception's words in a problem (spec 9.0);
  notifications as Server-Sent Events at the reader's pace, each event an id, a reconnection
  answered 204 (`spec/transcoding.md` 0.1.0, decision 0037). A gateway counts an `accept` weight it
  cannot read as 1, refuses two `content-type` fields 415, answers 304 an `if-none-match` that holds
  `*` among other tags, takes a raw or text route's query of empty sequences, and drops a stream
  past `maximumUnsentBytes` before any byte of it goes. It refuses, as it is built, a route whose
  method is none of `http.proto`'s, that has no template or whose template is off its grammar,
  naming the route, two routes of one method that tie, naming both, and a notification where its
  procedure does not notify, or none where it does. Each side binds a request's message from the
  variables its gateway decoded of the route it matched, its query and its body: `bindRequest`, and
  the C# side's `HttpBinding.Bind`, of a message and its `BindingOptions`. A target that holds an
  octet past US-ASCII is refused 400 as HTTP refuses it, unmarked.
  The TypeScript gateway's own listener listens on `localhost`, both loopbacks, by default, once
  until it stops, and gives its address.
- beadc reads `google.api.http` and `idempotency_level` into the blueprint's routes and messages'
  shapes, under no feature, and writes one OpenAPI 3.1.1 document a blueprint, embedded byte for byte
  with a route table in each output with `http: true`; its rules `HTTP_*`; `beadc breaking`'s
  category `HTTP`, held under `WIRE` and `API` wherever a blueprint states a route, buf's
  `WIRE_JSON` among it.
- `spec/transcoding.md`, the transcoding's companion, its units in `spec/transcoding-units.txt`,
  which `spec/check.py` holds as it holds the spec's; `spec/transcoding.proto` and
  `spec/transcoding.json`, written by `spec/generators/make_transcoding.py`, which reads and writes
  every body beside protobuf's own Python library, pinned in `spec/requirements.txt`, and names each
  edge where it parts; an entry cites `spec.md`'s units behind `spec:`, `spec:9.2.5`.
- Protobuf's conformance suite's JSON tests through each side's mapping of protobuf's JSON, 5,601
  tests binary and JSON, the same two failures listed on both sides.
- `tools/check-transcoding.mjs`, which holds each side's route table and document of
  `spec/transcoding.proto` to what beadc writes, in CI's `builder` job.
- Each side's bench measures `transcoding.read.*` and `transcoding.write.*`: Bead's mapping of
  protobuf's JSON against its stock library's, on a message of every kind of field, and
  `--transcoding` runs those alone.
- `examples/hello` serves its service over HTTP too, by a gateway on a port of its own beside its
  WebSocket one, one server joined; `pairs.mjs` asks each server's gateway what a person asks with
  curl, and `transcript.txt` holds its answers.
- `spec/durations.json`'s places `gateway.timeout` and `gateway.heartbeat`, and the way `gateway` of
  `httpTransportServer.headersTimeout`, `httpTransportServer.bodyGracePeriod` and
  `httpTransportServer.sendGracePeriod`, a gateway's bounds being 15.12's; a gateway's place cites
  `transcoding.md`'s units, `transcoding:9.2`.
- The DevTools panel reads a `PAYLOAD_INVALID`'s detail with the package's own reader: a call's
  Overview tables its violations, a row each with its field, rule, words and bounds, then what the
  closing line counts, that its side stopped, or that the detail was cut; the Wire view sums one up
  on its line.
- The demo's sign-up, a service beadc generates from the demo's own `.proto`, its request held to
  protovalidate's rules: a refusal's violations each under its field, marked `aria-invalid` and
  described by them, one of no field above the form, and "Validate before sending" refusing before
  anything goes; `yarn test:demo` runs the demo's tests, and CI holds its generated code.

### Changed

- The spec moves to 0.8.0 (`spec-v0.8.0`), its companion, `spec/debugging.md`, to 0.4.0
  (`debugging-v0.4.0`), and the transcoding's companion, `spec/transcoding.md`, is first released,
  at 0.1.0 (`transcoding-v0.1.0`).
- The documents are brought to 0.7.0: the records, the spec and its companions in form alone, the
  READMEs and the matrix; no record moves, and the broker, a third language's core, the close code
  carried on `close` and the CEL step of payload rules stay ahead.
- The TypeScript side names a credential scheme to come `scheme 4` in `CREDENTIAL_UNSUPPORTED`'s
  detail, as the C# side and its own header refusals do, where it wrote the bare number.
- The builder, the TypeScript side and the example use Buf 1.75 and the current Oxlint and Oxfmt
  pins, their indirect dependencies refreshed, `fast-uri` past its four advisories among them; the
  C# side and the example use .NET SDK 10.0.403; CI uses Python 3.14.9 and Semgrep 1.182.1, and the
  builder's image Node 26.12.1.
- The demo shows its parts in scenes, one a tab: its calls, its payload rules beside the same
  sign-up over HTTP, the sign-up's OpenAPI document, its server and its metrics, and its code, both
  sides side by side; the address's fragment names the scene shown, the logs stay in a rail beside
  them that a visitor folds away, and its type scale, spacing and radii are penumbra's.
- A descriptor's `validate` gives its violations, and is given `failFast` and the bound of what it
  holds; a violation is answered `PAYLOAD_INVALID`, no longer `PROCEDURE_FAILED`, by the service
  manager. Generated code names `GENERATED_CODE_SUPPORTS_VERSION_4`, `GeneratedCode.SupportsVersion4`;
  the runtimes no longer carry version 3, so code generated before this release must be regenerated.
- The companion counts `PAYLOAD_INVALID` among each family's codes: a procedure takes 62 series in
  the server families and 75 in the client ones, `_OTHER` 74 and 75 (debugging 7.6, 7.7). Its 9.4's
  rows from its thirteenth on are one later, past the new one, and its 9.6's from its fifth on.
- The interop service is at revision 2, `checked` among its procedures.
- The example's count past 10 is a rule of its `.proto`, its failure retired, its service at
  revision 2.
- Spec 15.3 states that a side fails a connection with 1009 past its `maximumMessageBytes` (RFC
  6455 §7.1.7): it drains until the peer's close or its close timeout, its close unclean whatever
  code the peer answers with, and the side reports it naming the bound and its value. A side's close
  timeout, 5 seconds by default, bounds each closing handshake it begins, which a client SHOULD hold
  where its platform lets it. Spec 15.1 states what a side's transport, a client's as a server's, reports
  on its `error`: what it ends a connection for of its own — a protocol error, a 1009, a drop, or
  over HTTP an envelope past `maximumBodyBytes` and a batch that does not read — each once, as the
  connection ends, before its close, and a listener's throw; never a peer gone without its closing
  handshake, one its heartbeat drops, its own abort past its close timeout, nor over HTTP a server
  gone, a refusal of its own, an exchange lost or its inactivity timeout.
- Spec 13.4 and 14.3 count an in-memory transport among what never leaves the machine, and 15.1
  what it carries beside an envelope.
- `spec/durations.json`'s `transportClient.connectTimeout` gains the way `memory`, the in-memory
  client's connect.
- Generated code that writes a route table names `GENERATED_CODE_SUPPORTS_VERSION_5`,
  `GeneratedCode.SupportsVersion5`; the runtimes carry 4 and 5, so a project that generates no route
  table regenerates nothing.
- The HTTP transport's options take one policy object of hosts, origins, proxies and bounds, which a
  gateway takes too; a member given in it and beside it is refused, whatever its value.
- Decision 0008's axis carries the transcoding's companion beside the debugging one: its file repeats
  its `transcodingVersion`, and a release whose transcoding moved tags `transcoding-v`;
  `tools/release.mjs prepare` takes `--transcoding <move>`, and `tools/check-versions.mjs` holds its
  version and its tag.
- Decision 0022 states that a member the blueprint adds under no feature is a minor of
  `bead-blueprint/1`, which every older reader refuses by its closed schema, and that `requires`
  names what a target must play.
- The C# side's `IServerTransport` names the type its handles begin with, `Type`, which a join
  reads, and a connect refused before anything goes is a `ConnectException`, as the TypeScript
  side's `ConnectError`.
- Spec 15.12 states that a client bounds what it reads, an answer or an envelope a batch brings, by
  `maximumBodyBytes`, as both HTTP clients do.
- Both WebSocket servers report a drop as `<handle> is dropped: …`, naming `maximumUnsentBytes`, or
  `minimumSendBytesPerSecond` and `sendGracePeriod`, in the spec's spelling with their values,
  where the TypeScript side wrote `the client fell behind: …` and the C# side its option's name
  alone.
- Both HTTP servers report a drop in that shape, `<handle> is dropped: …`, naming
  `maximumOutboxBytes`, or `minimumSendBytesPerSecond` and `sendGracePeriod`, with their values,
  the pace's sentence the WebSocket's own, where the TypeScript side wrote `the client fell
  behind: …` and the C# side `<handle> is dropped behind its <Option>`, no value.
- `spec/durations.json` names a WebSocket's close timeout `webSocketTransport.closeTimeout`, by two
  ways, `client` and `server`, as `webSocketTransport.heartbeat` is, and both sides' harnesses play
  each, where `webSocketTransportServer.closeTimeout` was the server's place alone, its outcomes
  played by each client's tests.
- `spec/durations.json` holds an HTTP connection's inactivity timeout as one place,
  `httpTransport.inactivityTimeout`, by two ways, `client` and `server`, where
  `httpTransportServer.inactivityTimeout` and `httpTransportClient.inactivityTimeout` held the same
  outcomes apart: two owners share a place where the spec names one option for both and every
  column of the file agrees (decision 0014). The file holds 27 places, by 43 ways.
- Each destination a server's router lists says whether its connection closed, `isClosed` and
  `Destination.IsClosed`, its registration's as it is now; `registerDestination` takes `replaces`,
  the registration the caller holds, whose id the new one takes at once, under one lock on the C#
  side, so no relayed call meanwhile is answered `DESTINATION_UNKNOWN` (spec 14.1, 14.4, decision
  0019). Registering an id that is taken stays refused, closed or not: who may register which
  destination is the application's to decide, and the relay checks nobody.
- The interop service keeps its registrations by destination id: `register` refuses code 8 only a
  destination whose connection is open, or one that is no connection's, and registers anew in its
  place one whose connection closed; `unregister` takes out its caller's own.
- The conversation of a destination dead with its connection opens the device again as a new
  connection, under a handle never given, which registers the destination anew; each side's
  scripted player draws a new handle when a name opens again, and the conversations played in
  memory are 170 of the 175.
- The Web Worker client tells its worker's `error`, an exception its script did not catch, once as
  the connection ends, before its close, unclean, naming the error's message and where it was
  thrown; its server hears that close unclean, by `bead-lost`, as it hears a `disconnect` that is
  not clean (spec 15.1, decision 0036).
- The TypeScript side's transport client and server refuse a start or a connect in the C# side's
  words: `the transport client is already open`, `the transport server is already connecting`,
  `the transport server is starting`; a reconnect and a dispose as it connects too:
  `the transport client is already reconnecting`, `the transport client was never connected`,
  `the transport client cannot reconnect while <state>` and `the transport client was disposed as
  it connected`. Its service client and server refuse a second resolver as `<name> is already a
  registered resolver`, a window for what does not notify as `a window is given for <name>, which is
  no procedure of this service that notifies`, and a command a hook admits as `<name> is admitted by
  the hook <hook>, which a client side is given none of`. A send or a disconnect unless open is a
  `ReadyStateError` in those words too, `the transport client is uninitialized, not open`, its `got`
  and `expected` kept.
- A server's options name the form to write where an entry is refused for its form alone, on both
  sides: a hosts entry with a port names the host without it, a trusted proxy in brackets names
  its bare address, and the refused origins wildcard names `*`.
- The TypeScript side refuses a procedure's declaration in the C# side's words, naming it and the
  clause: `"echo" at 0/1, revision 3, is out of its range: a service and a procedure are from 1 to
  65535, a revision from 1 to 2147483647 (spec 16.2)`, and alike off its form and against its kind.
- The TypeScript side's json and text payloads refuse in the C# side's words, naming their encoding:
  `a json payload is not UTF-8`, `a text payload is not UTF-8`, `a json payload is not one JSON
  text`, `a json value holds a surrogate alone`, and the rest alike.
- A metrics registry that refuses a name says it alike on both sides, `the metrics registry holds
  1/1 as "echo", and is given "other": another name at its address`, as the TypeScript side wrote
  it, its ceiling naming the families it passes; and limits too small for a JWT say on both sides that `a side that takes or presents a JWT
  holds a chunk's envelope and an envelope of 1,024 bytes at least`, as the C# side wrote it.
- The TypeScript side's `TimeoutError` says what the C# side says at each wait: a call past its
  timeout `no answer came in 10 milliseconds`, a key set's ask at its deadline `the key set's ask
  for <issuer> was unsettled as its deadline was reached`, and a connection `timed out after 10ms`;
  it takes its words beside its `timeout`, which it keeps. A call on an ask unsettled at its
  deadline fails with that `TimeoutError`, as the C# side's with its `TimeoutException`, and one on
  an ask that failed with `the key set's ask for <issuer> failed`, its issuer unquoted.
- `tools/check-details.mjs` holds each allowed site itself: each carries its marker, `// ! a detail
  of the side's own words: <why>`, on its line or right above it, and its file counts its marked
  sites, so a new site beside an allowed one fails by its line and a site moved holds.

### Fixed

- Connect cancellation, timeout and disposal bound each supplied provider or HTTP executor even
  when it ignores cancellation. WebSocket clients join one live credential-provider call per
  client. An abandoned call is cancelled and waited out within the next attempt's own bound, then
  the provider is called anew. Clients observe late failures and notify provider completion outside
  the connect's continuation.
  A provider's own cancellation is its failure; a late HTTP connection is released. A provider's
  completion callback runs after connect settles and cannot refuse that connect.
- Generated HTTP clients read gateway refusals and intermediary statuses as Bead failures, keep
  status and Retry-After in their detail, distinguish body bounds from malformed payloads and lost
  streams, and accept a base URL path. Authorization follows the transports' field check; event
  decoding is bounded and linear. C# disposes only its own handler; fetch uses same-origin credentials.
- HTTP clients count an exchange whose executor fails after dispatch as handed over and lose the
  connection. An executor's own failure is reported once before the close; answer reads, listens
  and disconnects reach their ending on both sides, including a cancellation the executor raises.
- Every gateway response body obeys its send pace and maximumUnsentBytes bound: whole answers,
  problems, the OpenAPI document and events. Whole bodies go in slices of at most 64 KiB; a drop
  reports its bound once and releases the exchange and socket, cancelling a stream's call.
  Stream writes settle in order and return each notification's credit. The byte bound includes
  the host's exposed pending bytes and the write handed to it.

- beadc retries temporary work area creation when a concurrent invocation removes its empty
  `.beadc` parent, with at most three attempts.
- The TypeScript HTTP client releases a connection disposed between its 201 response and the end
  of connect, refusing the connect and ending Closed as the C# client does.
- A client's disposal releases a replacement its close listener opens before disposal settles.
  TypeScript's transport clients and the C# WebSocket client end Closed with no kept connection,
  as the C# HTTP client does.
- The C# gateway writes its heartbeat comment a heartbeat after its stream's last write, armed again
  by each write, as the TypeScript side does, where it wrote one each heartbeat whatever went; and
  it refuses a JSON text nested past 202 levels as `nested past 100` before its message is read,
  where it answered `not JSON` past 256.
- A relay words alike, on both sides, the `DESTINATION_UNREACHABLE` it answers a call whose
  credential leg B cannot carry: `it verifies another audience than the one the token names, or
  none`, `it was registered with no audience`, and `its transport leaves the machine in the clear,
  which a bearer credential never crosses`, where the TypeScript side said each its own way and the
  C# side the last another.
- The C# server's gauges count the credentials' sessions it keeps and those of them timed,
  `credentialSessions` and `timedCredentialSessions`, as the TypeScript server's do.
- The TypeScript session manager times a session stored with a token of its own on a connection
  that held none as one whose token it draws, as the C# side does: its gauges count it among
  `timedConnections`.
- The C# HTTP server tells nothing of a connection after its close: an envelope whose connection a
  `DELETE` closes as it is handed on is answered the 404 marked `connection-unknown`, as the
  TypeScript side answers it, where the router could hear it after the close and hold the
  connection for good; a connection's opening and its listens are told before its close too.
- The DevTools panel's redraws keep what their reader did: a block scrolled stays scrolled and a
  section opened or closed stays so, the Metrics view's exposition among them, as each second's
  reading redraws the view, and a call's detail keeps its folded branches while that call and tab
  stay shown.
- beadc compiles and lints projects on another drive than its installation, using a temporary copy
  of its options under the project's `.beadc/`.
- The TypeScript WebSocket client over `ws` offers no `permessage-deflate`, as the C# client does,
  so a third-party server cannot negotiate compression on one side alone.
- The demo's relay forwards a listen's `bead-after` and `bead-wait`, which the HTTP server needs:
  the page over `?transport=http` connects again, where every listen was refused 400 `malformed`.
- The TypeScript servers report a server not yet started as insecure unless its application says
  otherwise or it has TLS, as the C# servers do.
- The TypeScript HTTP server writes an answer that comes before its request's body is whole with
  `connection: close`, its connection closed in stages, as spec 15.12 states and the C# side does,
  where it kept the connection alive.
- The C# HTTP server resets, over HTTP/2, the stream of a request with neither `:authority` nor
  `host`, `PROTOCOL_ERROR`, under any hosts, `*` among them (RFC 9113 §8.3.1), as the TypeScript
  side's does, where it answered 403 `host-refused`.
- Both HTTP servers, both WebSocket servers and both gateways answer a request whose target holds an
  octet other than visible ASCII — a control character, HTAB and a bare CR among them, a space, DEL
  or an octet past US-ASCII — in its path or its query, or whose path's percent-decoding holds NUL,
  400 unmarked over HTTP/1.1 and its stream reset `PROTOCOL_ERROR` over HTTP/2, before anything else
  of it is judged, and tell no refusal (spec 15.12, transcoding 3.6, decision 0026): the C# side
  took a control character, which it upgraded at a WebSocket's address and answered a marked 404 at
  a path not its own, and the TypeScript side took `%00` in a path, which its gateway bound in a
  variable. `%00` in a query, and every other octet percent-encoded, stay taken.
- The C# gateway resets over HTTP/2 the stream of a request whose field or target HTTP refuses of
  its own, `PROTOCOL_ERROR`, nothing written, as the TypeScript gateway does, where it answered 400.
- The C# WebSocket server refuses an upgrade whose `Content-Length` is not zeros alone, a line it
  cannot read or two lines among them, 400 `malformed`, as the TypeScript side does.
- The C# WebSocket server tells a peer that drops without its closing handshake, its TCP
  connection ended or reset, by its unclean `Close` alone, no `Error`, as the TypeScript side does.
- Both WebSocket servers tell a message past `maximumMessageBytes` by one `error` of their own,
  `<handle> is closed with 1009: a message past its maximumMessageBytes, N bytes`, a `GenericError`
  keeping `ws`'s error as its `cause` on the TypeScript side, an `InvalidDataException` on the C#
  side, which told none; then an unclean close, which the C# side told clean when the peer's answer
  was a 1000.
- Both WebSocket servers report a connection's error once its close or its drop began, and tell its
  close all the same, so a listener of `error` that throws keeps no connection open, a drop's among
  them. The C# server tells at most one `Error` a connection: none past its own 1009, its drop, its
  abort after `CloseTimeout`, or its heartbeat's drop.
- The TypeScript WebSocket server gives `ws` its `closeTimeout`, so a peer that never answers its
  1009 is dropped after it rather than after `ws`'s own 30 seconds.
- The TypeScript WebSocket client takes `closeTimeout`, `CLOSE_TIMEOUT` by default, 5 seconds, held
  as the server's, and gives it to `ws`, so a server that never answers its `disconnect` or its 1009
  is dropped after it, as the C# client's `CloseTimeout` drops it, rather than after `ws`'s own 30
  seconds; over the global `WebSocket`, its platform bounds its close.
- Both HTTP servers report a drop once its connection's end began, its exchanges cut, then tell
  its close all the same, so a listener of `error` that throws keeps no connection open; a
  connection two late answers drop is reported once.
- Both WebSocket clients tell, once open, a protocol error on `error`, and a message past their
  `maximumMessageBytes` as `the connection is closed with 1009: a message past its
  maximumMessageBytes, N bytes`, a `GenericError` keeping `ws`'s error as its `cause` on the
  TypeScript side, an `InvalidDataException` on the C# side, then their unclean close: the
  TypeScript client told none once open, and the C# client told its own 1009 only when its server
  never answered, as its abort. Over the global `WebSocket`, whose `error` cannot be told from a
  drop, the TypeScript client tells none.
- The C# WebSocket client tells no error for a server gone without its closing handshake, its
  heartbeat's drop or its own abort past `CloseTimeout`, and tells its close all the same when a
  listener of `Error` throws, where the close was lost.
- Both HTTP clients tell, before their close, an envelope past `maximumBodyBytes`, an answer's or a
  batch's, as `the connection is closed: an envelope past its maximumBodyBytes, N bytes`, and a
  batch that does not read as `the connection is closed: a batch that does not read, …`, saying
  what of it does not, each an error of their own, where they told their close alone.
- The C# client validates a notifying procedure's subscribing request under `Validates`, as the
  TypeScript side does.
- The TypeScript service manager names a notification's window as the C# side does, `window 4`
  or `no window`, in the error of a second ask for it with another.
- A destination registered on a connection its router no longer holds is closed from its
  registration, unreachable at once, and never forwarded to (spec 14.4).
- A Web Worker client whose worker errs before the connection opens, its script failing to load,
  fails its connect with a `ConnectError` at once, rather than after its timeout.
- The C# in-memory server settles a connect in the turn after its listeners heard the connection,
  as the TypeScript side does, so a close of theirs fails the connect, where the client opened on a
  connection already closed.
- An in-memory connect given up on, by a dispose, its token or its clock, draws no connection: the
  TypeScript client hands its server an aborted signal, `accept(peer, { signal })`, which the
  TypeScript server honours. A cancel or a timeout met as its server draws the connection holds on
  both sides until the connect settles, what was drawn closed unclean and no close told, where the
  C# client opened it and a reconnection then closed it clean, and the TypeScript client left it
  open.
- The C# in-memory client carries an empty credential as none, as an empty field does and the
  TypeScript client does, where its server was handed an empty one.
- The TypeScript join refuses a transport that names no type, a join among them, with a
  `ProgrammerError`, as the C# side does, where it took one whose handles no transport owned.
- A TypeScript transport client's reconnection its signal ends rejects with a `CancelError`
  worded `the reconnection was cancelled`, as the C# side words it, the signal's reason its
  `cause`, where it said nothing.
- The C# interop service is offered whole by one service server, `checked` with its rules among
  its procedures, as the TypeScript side offers it, where a second one answered `checked`.
- The C# side's `FailureException.Header` stays redacted, its credential's scheme alone, whatever
  header it is given, as the TypeScript side's `FailureError` keeps it, where a header given from
  outside the router kept its credential.
- The TypeScript side's refusal of a debug filter given whole names a kind's number quoted as JSON
  writes a string, `not "153"`, as the C# side does (debugging 6.7, 6.8), where it named it bare.
- The TypeScript `failuresOf` refuses a service id that is no whole number from 1 to 65535 with a
  `ProgrammerError`, as the C# side's `FailureCatalogue` does (spec 16.2, 16.3), where it took one.
- The C# side refuses a router's limit out of its range by its name and its value
  (`WindowBytes is a whole number above 0, not 0`), the limits in the order of their names, and
  words a paced request that opens no subscription as the TypeScript side words it, where it said
  one rule for every limit.
- The C# metrics registry refuses a declaration in the TypeScript side's sentences, the name held
  and the name given quoted as JSON writes them, the families it overflows named and the spec's
  reason last, where its sentences were its own.
- The TypeScript side's `SESSION_REQUIRED` for an `OPAQUE` call before any session, and its refusal
  of an empty transfer opening, read as the C# side's: `no session is known for OPAQUE to stand
  for`, and `… of its payload at least, not 0`.
- The TypeScript side's pending calls hold a reservation's timeout as the C# side's do, refusing
  one past the longest timer or under a millisecond, where they reserved for the default.

## [0.6.0] - 2026-10-20

### Added

- `SECURITY.md` says how to report a vulnerability, privately, and what to expect of a personal
  project; the README opens on what Bead explores, shows it at a glance, and where it stands next
  to the alternatives.
- The benches measure HTTP and WebSocket, cross-language calls, notifications and allocation over
  repeated runs; `tools/bench-compare.mjs` compares their reports.
- `implementations/typescript/tools/bench.mjs` and `implementations/dotnet/tools/Bead.Benchmarks`: the
  same four layers measured on each side in the same units, the envelope codec, the `json` payload
  codec, an echo over a WebSocket on the loopback and a transfer of 20 MiB, by hand (README,
  Measurement).
- `tools/check-details.mjs`, in CI: no exception's message goes into a failure's detail but at
  the sites that report alone, or where the error is the side's own (spec 9.0), on either side
  (decision 0006).
- Each CI run keeps its coverage reports 14 days, among its artifacts: the TypeScript side's HTML
  and lcov, the C# side's cobertura files.
- Each side's envelope readers are fuzzed in its suite: seeded mutations of `spec/vectors.json`'s
  bytes, each read returning or refusing with a failure within a second; `BEAD_FUZZ_INPUTS` draws
  more for a longer run.
- `tools/fuzz.mjs`: coverage-guided fuzzing of both sides' parsers by hand, Jazzer.js on the
  TypeScript side and SharpFuzz with libFuzzer on the C# side, the envelope reader, the `json` and
  `text` codecs, the HTTP fields and the debug filter, seeded from the conformance files (README,
  Fuzzing).
- The DevTools panel places its detail right of the list, under it, or by the panel's width as
  DevTools' Elements panel does, and a splitter between them sizes both; the panel keeps both
  choices.
- Debugging 9.7 states that a call made on a connection that closes fails as closed,
  `DisconnectError`, `DisconnectException`, even when the signal it was given is that of a call the
  close ends; an exit of `spec/metrics.json` closes a connection while a call on it awaits its
  command, and counts both `closed`, once each.
- A router limit of the protocol's, `maximumAnsweringCalls`, `MaximumAnsweringCalls`, 64: a
  requester holds its calls on a connection to it, failing one past it before it goes, and a request
  past it is answered `CAPACITY_EXCEEDED` before anything else of it is read, on every transport
  (spec 9.1, 9.2's new step 3; decision 0033). Each side gauges `largestAnsweringCalls`, the busiest
  connection's, which its health warns on at 80%.
- A server holds what waits for a client's socket to `minimumSendBytesPerSecond`, 240, past
  `sendGracePeriod`, 5 s, and a WebSocket server to `maximumUnsentBytes` besides, dropping and
  reporting a client behind them, its close unclean; over HTTP, an answer or a listen's batch behind
  its pace is an exchange lost, its connection closed at both ends (spec 15.7, 15.12; decision
  0033).
- Both transports' servers bound a request's head, `headersTimeout`, 30 s, answered 408 as HTTP
  answers it, and an HTTP server a body, `minimumBodyBytesPerSecond`, 240, past `bodyGracePeriod`,
  5 s, refused 408 `too-slow`, marked and told (spec 15.6, 15.12; decision 0033).
- A server's router tells each access it refuses, `accessRefused`, `AccessRefused`: its stage, the
  code answered, its reason, the credential's scheme, what was called, the connection, and the
  refused request's own address and port, which its transport hands beside each envelope; never the
  credential, nor a claim (spec 13.12, 15.1; decision 0034). `spec/vectors.json` gains
  `credentialRefusals`, the reason of each credential refused but a `JWT`'s.
- The conversations of 9.2's new step 3 and of a request held to `chunkBytes`; the transports'
  cases of a WebSocket server's connections, a body's rate and a head's time; the durations of
  `sendGracePeriod`, `headersTimeout` and `bodyGracePeriod`; and an exit that counts a request past
  the calls its connection has answered.

### Changed

- The spec moves to 0.7.0 (`spec-v0.7.0`), and its companion, `spec/debugging.md`, to 0.3.0
  (`debugging-v0.3.0`).
- The documents are brought to 0.6.0: the records, the spec and its companion in form alone, the
  READMEs and the matrix; no record moves, and the broker and what remains of the fuzzing and the
  measurement stay ahead.
- The DevTools panel uses penumbra's spacing grid and a shared radius scale, with comments for
  measured glyphs, strokes and native slider alignment.

- Both sides close a closing connection's sending transfers with its receiving ones, before they
  settle its calls: every transfer of the connection ends, and every call of it is taken out, before
  any of its calls is counted.
- The README says why nothing is published before 1.0.0: the wire, the names and the API change
  freely until then, with no deprecation cycle.
- The DevTools panel reads at DevTools' own density, penumbra's type scale set to 12 px under a
  skin of DevTools' own colours: its controls and their groups stand 22 px, its record and clear
  icons are drawn centred, its controls and tabs are of one look in both themes, and its bar holds
  on one line on a wide panel. Its tabs move on the arrow keys, Home and End, its filter's syntax opens from a
  `?` beside it, and an exchange's labels stop short of the next lane, whole in a tooltip.
- The `json` codec reads and writes a large payload in a fraction of the time, its output the
  same: the C# side writes a string that holds no escape as its bytes, and the TypeScript side
  finds the end of a string by search rather than character by character. A 64 KiB echo over a
  WebSocket goes in a twelfth of the time on the C# side, a 20 MiB transfer in an eighth.
- The toolchain is current: buf 1.74.0, Playwright 1.64.1, oxfmt 0.73.0, oxlint 1.88, Roslyn 5.9.0,
  xunit.v3 4.0.2, and OSV-Scanner 2.7.0 and Semgrep 1.181.0 in CI; beadc's image is on Node 26.12.0.
  The floors stay (protobuf-es 2.13, Node 24.9).
- A redirect, 301, 302, 303, 307 or 308, is judged as any status that is not 2xx, its
  `bead-refusal` left unread, on both sides (spec 15.6): the C# side's listen counts a marked one
  lost and listens again, and its send no longer rejects one. The TypeScript side's fetch receives
  `redirect: 'manual'` (`IFetchInit.redirect`), so a connect answered with a redirect names its
  status on Node, and `the server drew no connection: a redirect` in a page, which reads none.
- A redirect followed all the same by a fetch or a handler given is caught at its answer, read from
  `redirected` on the TypeScript side, which `IFetchResponseLike` may now say, and from the
  response's `RequestMessage` on the C# side: its connect fails
  `the server drew no connection: a redirect followed`, and a send or a listen loses its
  connection, its answer never read. The C# side refuses at construction, with an
  `ArgumentException` naming `AllowAutoRedirect`, a `Handler` whose innermost `HttpClientHandler`
  or `SocketsHttpHandler` would follow.
- On the TypeScript side, the header a resolver, its `admit`, its callback and a `beforeRequest` are
  handed is an `IHandedRequestHeader`, exported beside `IRequestHeader`: its credential, a
  `HandedCredential`, says a `JWT`'s scheme alone, so a procedure that reads a `JWT`'s token there
  no longer compiles. The C# side's `RequestHeader` says so with a `Credential` whose `Token` is
  none.
- A WebSocket server bounds its connections, `maximumConnections`, 10,000, and
  `maximumConnectionsPerAddress`, 64, an upgrade past them refused 503 `busy` before its 101: behind
  a proxy it now needs `trustedProxies` or `unnamedProxies`, as an HTTP server does, or every client
  past the 64th is refused (spec 15.2, step 8, 15.12; decision 0033).
- A request that came whole, and a transfer's opening, is held to `chunkBytes`, answered
  `ENVELOPE_TOO_LARGE` past it, as its requester sends it (spec 12.2). An HTTP server's
  `maximumWaitingExchanges` follows its router's `maximumAnsweringCalls`.
- The TypeScript HTTP server's answers are held to `minimumSendBytesPerSecond`, as the C# one's were
  to Kestrel's `MinResponseDataRate`, which the C# side sets to none, Bead's rule in its place, as
  Bead's body rate replaces Kestrel's `MinRequestBodyDataRate`; a head is answered 408 at 30 s,
  where Node's 60 s held, the transport setting `headersTimeout`, `requestTimeout` and
  `connectionsCheckingInterval` on every server it listens on, those its `createServer` builds
  among them.
- An HTTP outbox past its bound is reported as it closes its connection (spec 15.9).
- Spec 9.2's steps 3 to 8 are steps 4 to 9, and 15.6's rows from 409 on one later, past its new 408;
  debugging 9.4's rows from its second on are one later. Spec 15.12's table names the transports
  each bound holds on.
- Three conversations ask `bytes` for the result they send as a transfer, and the one of a relay's
  legs' payload limit sends leg A's request whole within `chunkBytes`; leg B's header, counted call
  by call, is its twins'.
- Spec 15.12 states that a head's 408 comes past its time and within 2 seconds of it, on the
  platform's clock, as Kestrel's heartbeat answers a connection's first head 1 to 2 seconds past it.
  An `expect` of `spec/transports.json` may name `after`, the soonest what it reads may come, which
  the head's two cases set to their `headersTimeout` less 100 ms; a runner that misses a `within`
  tells when the response came, or that it never did.

### Removed

- `transportCredential` from `IAdmissionRequest`, `IRequestResolverProps` and `ISessionRequest`,
  and `forwardsCredentials` from `IRequestHandler`, on the TypeScript side;
  `SessionRequest.TransportCredential` and `IRequestHandler.ForwardsCredentials` from the C# side's
  public surface, and `RouterCore`, `RouterCoreOptions`, `IRouterCorePort`, `CoreRequest` and
  `AnswerInfo`, internal as the TypeScript side's core is. A procedure no longer takes a credential
  unverified to pass on; a relay's destination does.

### Fixed

- The C# HTTP server tells a listen that replaces another as held before it tells the end of the
  one it replaced, as the TypeScript side does, so a count of the listens held never falls to 0
  as one takes over.
- The DevTools panel's control borders reach at least 3:1 contrast against their surfaces in both
  themes.

- On the C# side, a resolver hears its signal before its call's rejection when its connection
  closes, whatever scheduler it runs on: the teardown cancels each incoming call's token in its own
  turn, by `CancelAsync`, its callbacks run after it. On the thread pool under load, a resolver
  could catch its outgoing call's `DisconnectException` with its token not yet cancelled.
- In the DevTools panel's Envelopes mode, the call whose envelope is clicked stays selected, each of
  its envelopes marked, as its row is in the Calls mode.
- Spec 15.6 states that a send answered with a redirect is lost, as both sides play it, and that a
  page reads no status of a redirect; it said the send failed.
- Both sides hand `sessionOf` what a transport carried beside a request presenting `ELSEWHERE`
  alone, as spec 15.1 says; one presenting none, `OPAQUE` or a `JWT` came with it all the same.
- On the C# side, a relay refuses an `ELSEWHERE` that leg A's transport carried nothing for, to a
  connection of its own as to any other leg B, `DESTINATION_UNREACHABLE`, as the TypeScript side does;
  no transport reaches it today.
- On the C# side, a call or a command presenting `Credential.Elsewhere()`, nothing for its
  transport to carry, a JWT with no token, or a scheme to come is an `ArgumentException` before the
  call starts, not counted, as the TypeScript side's `ProgrammerError` is; it failed counted,
  `DESTINATION_UNREACHABLE`, or went with a scheme no side writes (spec 13.4, debugging 9.3).
- On the C# side, a call that would present a default withdrawn is counted, started and ended
  `SESSION_REQUIRED`, as on the TypeScript side, and fails after a programmer's error and before a
  connection not open, as there.
- On the C# side, a request whose sending fails as its router is disposed is rejected as disposed,
  as the TypeScript side rejects it, not with the transport's refusal, which raced the disposal.
- On the C# side, an HTTP body whose read Kestrel fails — slower than its rate, a malformed chunked
  one — is answered the status of its failure, unmarked, its connection closed, never 200 and empty,
  which said the server had the envelope (spec 15.7).
- Every answer an HTTP server writes before its request's body is whole closes its socket in
  stages, its write side first, so its client reads it before the close, the TypeScript side's 404
  `connection-unknown` among them, which kept its socket and drained the body (spec 15.12).
- Spec 8.3's open point closes: a receiver bounds the calls a peer has it answer on a connection
  that keeps it, a WebSocket's or a Web Worker's, and what it holds of their requests in bytes (spec
  9.2, step 3, 12.2).

### Security

- A procedure is handed no bearer credential its call came with, on both sides: its resolver, its
  admission, a `beforeRequest` and a relay's `beforeRoute` read the call's session, and of a `JWT`
  its scheme alone; what a transport carried beside an `ELSEWHERE`, and a `JWT`'s token, reach the
  side's verifier and a relay alone. A registered resolver and its `admit` were handed both, and on
  the C# side so were a `BeforeRequest` and a relay's `BeforeRoute`.

## [0.5.0] - 2026-10-14

### Added

- `beadc check` refuses, `CSHARP_NAMESPACE`, a `csharp_namespace` that is no C# namespace,
  identifiers of ASCII letters, digits and `_` by dots: the C# target writes it as it is, so
  anything else would be code of the `.proto`'s author in every consumer's build.
- CI holds the supply chain: every action pinned by its commit's full sha, its version beside it;
  OSV-Scanner over every lockfile and NuGetAudit over every C# package, direct or transitive, a
  known advisory failing the run; Semgrep's community rules for TypeScript, C#, GitHub Actions and
  secrets over the code. No dependency runs a script as it installs, but buf's and esbuild's,
  named in each `package.json` (decision 0006).

- Each side's tests run under coverage in CI, and what they run, lines and branches each, holds the
  side's floor in `tools/coverage-floors.json`: `tools/coverage-report.mjs --floor` fails under it,
  or where nothing was measured, and writes the report into the run's summary. A floor sits half a
  point under what was measured and rises with `--raise`, never down but by a decision (decision
  0006). The C# side is measured over the whole solution, its six test projects.
- A WebSocket upgrade that carries no `Origin` carries its `Authorization` beside every envelope
  of its connection, which a request presenting `ELSEWHERE` stands for, resolved per request by the
  verifier as over HTTP; one that carries an `Origin` carries none, a page's browser writing its own
  authentication on it. A client writes the credential its connect is given, `credential` or
  `credentialProvider`, `Credential` or `CredentialProvider`, a string or a provider called at each
  attempt, a reconnection's included; it is refused over a URL in the clear off the loopback and, on
  the TypeScript side, over a `WebSocket` constructor without `ws`'s shape; and an upgrade with two
  `Authorization` fields is refused 400 (spec 15.2; decision 0032).
- A server counts the proxies on every path to it that `trustedProxies` does not name,
  `unnamedProxies`, `UnnamedProxies`, 0 to 8, over HTTP and over WebSocket: one whose address the
  list holds costs none, any other one of the count, so a router whose addresses its platform does
  not publish is passed, and a count past 8 is refused as built; a platform that publishes its
  ranges is named in the list (spec 15.12; decision 0030).

### Changed

- The spec moves to 0.6.0 (`spec-v0.6.0`), and its companion, `spec/debugging.md`, to 0.2.1
  (`debugging-v0.2.1`).
- `beadc breaking` refuses a bare waiver of a breaking rule, `--except PROCEDURE_SAME_NAME`, and of
  buf's, `--except buf:FIELD_SAME_TYPE`, exit 2, naming the subject's form or a path: kept in a CI,
  it would waive a later change's finding too. A waiver names its subject or its `.proto` path, as
  buf's `ignore_only` does; a warning of `check`'s, which finds no subject, is still waived by its
  name (decision 0022).
- Without `clean`, `beadc generate --check` fails on a `_bead.ts` or a `*Bead.cs` under beadc's own
  header that the source no longer gives, and `generate` names it and leaves it: nothing but beadc
  writes one, so a service a source dropped no longer ships in silence. Under `clean`, `generate`
  still takes it out.
- The DevTools extension's hook and bridge post to the page's own origin, `'/'`, never `'*'`, which
  would reach a document the window navigated to.
- The C# side's projects build under the threading analyzers' VSTHRD100 and VSTHRD101: an
  `async void`, an `async` lambda given to an event among them, fails the build. The WebSocket
  connection's close awaits `CancelAsync`, and the C# README names the analyzer for an
  application's own listeners.
- A client transport's `carriesCredential` is `carries(credential)`, `Carries`, on both sides: a
  WebSocket carries the bytes its upgrade carried alone, compared in constant time. A client refuses a credential with a space or a tab first or last,
  which no field value holds (spec 15.5). The TypeScript WebSocket server's `connection` event shows
  the upgrade headers aside, as the HTTP server's shows a connect (decision 0032).
- A server given no address listens on `localhost`, both loopbacks, `127.0.0.1` and `::1` on one
  port, as Kestrel's `ListenLocalhost`: no other process can answer a client that reaches it by
  `localhost` on the other family. `localhost` is the one name an address takes; a port taken on
  either family fails the start, a drawn one is drawn again; where the IPv6 loopback is absent it
  listens on `127.0.0.1` and reports it (spec 15.12; decision 0024).
- The TypeScript HTTP transport's `createServer` is called once per address bound, told it as
  `{ address }`: an application that configures its server after building it configures each.
- Decision 0030 is renamed for the count it holds, "A server believes `X-Forwarded-For` from the
  proxies it names and as many unnamed ones as it counts", its file with it; every citation moves.
- A relay answers a result leg A cannot carry, one past leg A's limit, `PROCEDURE_FAILED` with no
  detail, whatever refused it, `PAYLOAD_TOO_LARGE` among them, as a server answers a result its side
  cannot send, and reports why it did not go out with leg A's connection; an answer leg A's
  transport did not take goes nowhere again, and is reported. 34 would say the request was refused
  at its admission, though the destination's procedure ran (spec 14.5; decision 0019).
- A failure a side answers for an error of its own, a resolver that throws, a verifier or an
  admission that fails, a result it cannot send, an answer leg A cannot carry, a codec that throws
  other than a refusal, carries no detail of that error, never an exception's message, which is
  reported; `PROCEDURE_FAILED` so answered carries none, as OWASP ASVS 5.0's 16.5.1 returns a
  generic message to the consumer of an unexpected error (spec 9.0; decision 0001).
- The documents are brought to 0.5.0: the records, the spec in form alone, the READMEs and the
  support matrix state what it carries as what holds, and what is ahead, the bounds a server keeps
  against a peer, a security event for a refused credential and the parsers fuzzed, where Bead goes;
  the broker as a transport moves to 0.6.0. No record changes its number or its file.

### Fixed

- The C# WebSocket client follows no redirect answered to its upgrade, as the TypeScript one does:
  a 3xx fails its connect, its status named (spec 15.6; decision 0032).
- The TypeScript side puts nothing of an error its envelope codec throws, other than a refusal, in
  the failure it answers: the exception's message, which a peer's bytes could reach, is reported,
  never sent (spec 9.0).
- The C# side answers a request its envelope codec throws on, other than a refusal,
  `ENVELOPE_MALFORMED` with no detail, where it answered nothing and the call waited out its
  timeout; such an error, at the prefix or past it, is reported once, with its connection
  (spec 9.0).

## [0.4.1] - 2026-10-13

### Added

- A WebSocket server believes `X-Forwarded-For` from the proxies it is told of, `trustedProxies`,
  `TrustedProxies`, as an HTTP server does: the same entries, the same refusals as it is built, a
  network of prefix 0 among them, and the same walk of the upgrade's field, so a connection behind
  a proxy it names is named and told by its client's address, never the proxy's. It bounds no
  address, so nothing else moves (spec 15.12; decision 0030).
- `spec/check.py` holds every count the tables of files of `docs/support.md` and the README state
  to the files it counts: the vectors and each group's, the conversations, the transports' cases by
  transport and by clock, the clock cases, the durations' places, ways and inputs, the identities'
  names, ids, kinds, ways and folds, the codecs' payloads and values, the filters and their calls,
  the expositions and the exits, and what each side plays; the protobuf suite's tests to its
  runner's floor; and a table or a row that loses a count, or a row that states a number none
  holds, fails (decision 0006).

### Changed

- The spec moves to 0.5.0 (`spec-v0.5.0`); its companion, `spec/debugging.md`, stays at 0.2.0.
- A relay refuses a call that opens a subscription with the detail "this relay carries no
  subscription", on both sides: a relay carries none, and one that would is a decision of its own.
- The documents are brought to 0.4.1: `beadc breaking` is stated as CI runs it, against the last
  release, which carries the interop's blueprint and `examples/hello`'s; a WebSocket connection's
  handle is named by its client's address (decision 0025); the README's roadmap puts the
  penetration test next, the broker at the product's 0.5.0 and the hop bound further. Decision 0017
  cites the interop schema's pattern as it is, and `examples/hello`'s README names the C# packages
  as decision 0008 does. No record is merged, renamed or split.

## [0.4.0] - 2026-10-13

### Added

- Every server transport tells each refusal it judges of its own, the event `refusal`, `Refusal`, on
  both sides: its status, its reason, the request's authority and origin as they came, and the
  client's address and port, never its target, a token or a credential; the 404 that ends a listen
  or an exchange as its connection closes is told by `close` alone (spec 15.1; decision 0026). Its
  record is `ITransportServerRefusal` on the TypeScript side and `TransportServerRefusal` on the C#
  side, `IServerTransport` gaining `Refusal`; a throw of its listener is reported through `error`
  with the empty handle. `spec/transports.json` checks it at every marked refusal.
- On the TypeScript side, `IHTTPResponseLike.stream`, through which an HTTP/2 stream is reset, and
  `IHandshakeRequestLike.url`, the target an upgrade's authority is read from, both optional.
- `.claude/workflows/bead-release-documents.js`: a release brings to itself every document that
  states what holds and where Bead goes — the records, the spec and its companion, the READMEs, the
  matrix, `CLAUDE.md` — what landed in the present and what is ahead kept ahead, the spec moving in
  form alone, records regrouped, merged, split or renamed where that reads clearer, a number never
  given again, every citation moved with them; `tools/release.mjs prepare` lists it among what a
  release owes by hand.
- `docs/support.md`'s "Leveled down": each place where every side keeps to what one platform can do
  though a standard allows more, with the standard, what forces it, what would lift it and the tests
  that hold it on each side.
- `spec/units.txt` and `spec/debugging-units.txt`: every unit of each document, its front matter and
  each section's lead included, whether an entry cites it or why none does, and the sha256 of its
  text. `spec/check.py` holds each reason by its rule — a `lead` or a `defines` unit carries no key
  word, a `twins` unit is named by its own number, `spec 15.10`, in a test's title or a comment just
  above its declaration, on each side, a `builder` unit by beadc's, an `open` one by its document's
  status line, an `owed` one printed — and fails when a unit's text moved, naming what plays it,
  until `--write-units` acknowledges that unit by name. Each side's twin tests name the units they
  hold.
- The conversation `a cancel that crossed its answer is dropped, nothing reported` (spec 12.9.6).
- beadc marks a deprecated procedure, service and failure at compile time, in both targets alike:
  JSDoc's `@deprecated` and C#'s `[Obsolete]` with `DiagnosticId` `BEAD0001`, on every declaration
  each target writes for it, with the blueprint's deprecation message or "No replacement is named.";
  in TypeScript, a deprecated name passed to `on`, `of` or `is` is marked by its own overload.
- A failure's deprecation in the blueprint, from protobuf's `deprecated` on its enum value.
- `PROTO_FILE`: `beadc check` refuses a `proto` path off its form (`..`, an absolute path, a
  backslash) or one `proto.files` does not list, and a service's `proto` in a blueprint with no
  `proto`.
- `beadc breaking` names each finding's subject, its entity by ids (`service:1/procedure:4`), in
  text, `json` and `github`; `WAIVER_UNUSED`, a warning, says a waiver that waived nothing.
- `AGAINST_BLUEPRINT`, a warning: an earlier's committed blueprint that its `.proto` contradicts, or
  one named and missing.
- `clean` in `beadc.yaml`, buf's opt-in removal of what `generate` no longer writes.
- An HTTP server answers CORS to the origins `origins`, `Origins`, names, and to no other, on both
  sides: their preflight is answered 204, `Access-Control-Allow-Methods: GET, POST, DELETE`,
  `Access-Control-Allow-Headers` naming `Authorization` and the names the preflight asks, then `*`,
  so a browser that caches no wildcard keeps the answer, `Access-Control-Max-Age: 7200`; every
  answer to them once their origin is judged names it and exposes every field. A page of a listed
  origin now connects, calls and listens over HTTP, as it did over WebSocket, its tracing's fields
  among its requests, and presents `ELSEWHERE` in `Authorization`, which HTTP alone carries (spec 15.12;
  decision 0027).
- `yarn test:browser`, on the TypeScript side, in a Playwright config of its own: a page Chromium
  loads from another origin calls each side's interop server over HTTP with the bundled HTTP client,
  and CI's .NET job runs it against both. Both interop servers name the origins
  `BEAD_INTEROP_ORIGINS` lists.
- `protoRuntime` in a TypeScript output of `beadc.yaml`: the module a generated `proto` codec
  imports `checkProtoRecords` from, `@francisdesjardins/bead/proto` by default, or a path relative
  to the output, as `runtime` names its own.
- Each side reads a `proto` payload's records against its message's descriptor before its stock
  library does, and refuses what protobuf refuses where a library reads on: a record past the end of
  its message, a packed record whose values do not end at its length, a varint of more than 10
  bytes, a tag of more than 5 bytes or past 32 bits, a length past the bytes after it, a field at a
  wire type its type does not take, and a map's entry with a field it does not declare (spec 17.9.5,
  17.9.6; decision 0028). The check lives in `@francisdesjardins/bead/proto`, `checkProtoRecords`,
  and in the `Bead.Protobuf` assembly, `ProtoRecords.Check`; the four open rows of the support
  matrix where a stock library read what protobuf refuses close, and a known field at a wire type
  its type does not take, and a map's entry's undeclared field, are two rows of its "Leveled down".
- Each side's generated `proto` codec plays protobuf's conformance suite, v36.2, and both read one
  corpus alike, in CI, through `tools/protobuf-conformance.mjs`, its runner fetched by its pin,
  `tools/protobuf-conformance/runner.json`; Google.Protobuf's order of the unknown fields it writes
  back, and its leaving out a map's entry's key at its default, which protobuf-es writes, are
  platform rows of the support matrix.
- The DevTools panel reads a call whole. Calls shows a row a call, its steps and its envelopes met by
  its call id on its connection, its outcome in words, a command the server made read the right way
  round, and its envelopes beneath it in words; a subscription keeps its last 50 notifications and
  counts the others. A call's detail has five tabs: Overview, its failure whole; Payload, as a tree;
  Exchange, its envelopes as beads on its thread in SVG, a third lane for a destination behind a
  relay, a transfer's bytes against its credit; Diff, a notification against the one before it, an
  answer against its procedure's last; and Trace, the stack that made it, each frame opened in
  Sources. State rebuilds a client's session, calls in flight, subscriptions and their credit, and
  transfers at any moment a cursor stands on, replaying nothing; Timeline draws every call on one
  axis of time, and a span dragged across it bounds the list. The bar pauses (`Ctrl+E`), clears
  (`Ctrl+L`), keeps the log across a reload, exports the records as JSON, `bead-devtools-log`, and
  imports them back, and its Requests, Commands, Notifications and Failed buttons filter in one
  click; the keyboard moves through the calls, and a call's context menu copies its payloads or a
  snippet that makes it again by the page's own service manager. Metrics shows a row a procedure and
  its calls a second over the last minute, a procedure's name showing its calls alone; Wire names
  each procedure a client told, says a listen for a `POST` with no body, and copies an exchange as
  the skeleton of an entry of `spec/conversations.json`, a credential's own bytes zeroed. An empty
  panel says why and offers to reload the page.
- The extension's hook, while a panel watches, tells the panel more of each call: a failure whole —
  where it was raised, the relays it crossed, its destination, the call id its envelope named — the
  call's options whole, `destinationId` and `closeOnTimeout` among them, each payload as a tree of
  its preview's bounds beside its text, the stack that made each call made, and an envelope's time
  as the page's time origin and its monotonic reading since. The hook's protocol stays 1, and a page
  no panel inspects pays nothing.
- `requireCredential`, `RequireCredential`, a server's relay's admission by default (spec 14.3).
- `largestAddressConnections` among an HTTP server transport's gauges, under
  `maximumConnectionsPerAddress`, on both sides: the health check warns at 80% of it, so a proxy
  left off `trustedProxies` shows on `/health` before the first 503 (decision 0030).
- `isCredentialWithdrawn`, `IsCredentialWithdrawn`, on a client's router: whether its default
  credential stands withdrawn (spec 13.4).
- `spec/transports.json` plays the client's address behind the proxies a server names: the walk
  past two networks, a field from a socket no entry holds, an entry that is no address, a refusal
  told behind a proxy, and an entry's node forms held in one form (spec 15.12).

### Changed

- The spec moves to 0.4.0 (`spec-v0.4.0`), and its companion, `spec/debugging.md`, to 0.2.0
  (`debugging-v0.2.0`).
- A decision record's number names its decision for good and is never given to another: records
  are still regrouped, moved in the index and renamed between releases, but none is renumbered,
  and one merged into another keeps a short file naming its successor (`docs/decisions/README.md`,
  the `bead-release-documents` workflow).
- The documents are brought to 0.4.0: the records, the spec and its companion in form alone, the
  READMEs, the support matrix and `CLAUDE.md` state what holds and where Bead goes. What a `proto`
  payload is, protobuf's format with Bead's own rules and its bound of 100, which decision 0018 held
  beside the service layer, is a decision of its own, 0031; 0018 keeps the layer, and the index
  groups 0016, 0028 and 0031 under Payloads. No record is renumbered.
- A WebSocket server names each connection `type=WS;ip=…;port=…;ordinal=…`, by its peer's port and
  the rank it was taken at, so no two connections share a handle. On the TypeScript side,
  `generateHandle` takes `{ ip, ordinal, port, type }`, `port` optional, one
  `ITransportServerHandleInfo` in place of `ITransportServerClientHandleInfo` and
  `ITransportServerDrawnHandleInfo`; `generateDrawnHandle` goes, and the socket form of
  `TransportServerConnectionHandle` ends in its ordinal (decision 0025).
- `hosts`, `Hosts`, lists hosts without their port, taken besides `localhost`, the names under
  `.localhost` and IP literals, which every server takes; each is compared by its host, the
  request's port aside, so `bead.test` takes `bead.test:8443` and `bead.test:80`; `[]` takes those
  every server takes; `['*']` takes every host. An entry with a port, an empty one, one that is no
  host, or `*` beside another is refused as the transport is built (decision 0024).
- `origins`, `Origins`, is checked as the transport is built: each entry is an origin as RFC 6454
  serializes it; `*` and `null` are refused.
- A request names its host by its absolute-form target, then over HTTP/2 by its `:authority`, then by
  its `Host` (RFC 9112 §3.2.2, RFC 9113 §8.3.1), on both sides: the TypeScript side answered an
  absolute-form target 404 and read `host` before `:authority`; the C# side answered 400 a `Host`
  that differed from its absolute-form target. Such a target is read as it came, `http://` or
  `https://` in lower case and an authority, a userinfo or a colon with no port answered 400; the
  `Host` beside it is judged as one field line alone, which an HTTP/1.0 request may leave out.
- Both sides answer a host holding a percent-encoded octet, `*`, `+`, `,`, `;` or `=` in a name, an
  `IPvFuture` literal or a colon with no port 400 over HTTP/1.1 and with a stream reset over HTTP/2,
  as the C# side's server did: the TypeScript side took them.
- `spec.md` 15.1 states that a transport draws each connection's handle and gives none twice, 14.4
  follows it, 15.12 states a request's authority, a host's grammar and the hosts every server takes,
  and 15.13 goes: one point is open, section 8.3. `transports.json` adds nine cases, the hosts every
  server takes, a list adding to them, `[]`, `*` and an absolute-form target, over HTTP and at a
  WebSocket's address, and the forms a host is not to the 400 it answers; a step's request names
  its version and its target, absolute-form among them.
- The TypeScript side names a client that comes over IPv4 to a dual-stack listener by its IPv4
  address, in its handle and its address, as the C# side does.
- A server listens on `127.0.0.1` unless `start` is given an address, on both transports and both
  sides, where it listened on `0.0.0.0`; a container, or any server another machine reaches, says
  `0.0.0.0` or `::`. On its defaults a server is secure (spec 13.4). An address is an IP address
  written bare, by RFC 3986's grammar: a name, `[::1]`, `127.1` or `0` fails the start on both sides
  (spec 15.12; decision 0024).
- A request whose field holds a control character other than HTAB, or an octet past ASCII, is
  answered 400 unmarked on both sides, at both transports, before anything else of it is judged: the
  C# side took the first, the TypeScript side the second (spec 15.12; decision 0026). Over HTTP/2
  its stream is reset, but where Node's HTTP/2 parser drops a field holding a control character
  before the TypeScript side's transport reads it, and where Kestrel ends the session of an octet
  that is no UTF-8, both in one platform row of `docs/support.md`.
- A WebSocket client names the status and the reason of an upgrade refused, over `ws` and on the C#
  side; an HTTP client's connect names its reason. The global `WebSocket` reads nothing of a refused
  upgrade. On the TypeScript side, `IWebSocketLike.on` takes `unexpected-response`, `ws`'s, its
  response an `IUpgradeResponseLike`.
- The C# clients race the address families of a name, as RFC 8305 asks: a connect by `localhost` to
  a server on one family no longer waits two seconds on Windows.
- `spec.md` 15.1 states the refusal a server tells, 15.6 what a client names of one, 15.12 the octets
  a field holds, the address a server listens on and a client's port, and 13.4 judges a server by
  the address it listens on alone. `transports.json` gives every marked refusal what its server
  tells of it, `told`, its port `{port}`, which each runner fills with the port its step sent from,
  reads a head's characters as one octet each, and adds three cases: a listen held, answered the 404
  of its connection's close and told by none, and a field past visible ASCII, over HTTP and at a
  WebSocket's address.
- The conformance files cite the units they play and left uncited: 4.2 by the vectors of a kept
  bit, 5.1 by those that fail two checks, 5.2 by the header refusals whose detail says which check
  failed, 9.6 by the entries of the gate, 12.6 by the transfers placed out of order or delivered
  whole, 13.10.4, 14.5.3 and 17.2 by the entries that play them; `metrics.json` cites the rows of
  the companion's 7.2, 7.6, 8.1 and 11.3 its expositions write.
- `spec/conversations.json` pins the interop's failure details, fail's, ticks', denied's, logout's
  and register's, and each credit's `paced`, which its schema requires and `metrics.json`'s exits
  repeat; the generators take each interop code from the blueprint's catalogue, and `spec/check.py`
  holds each "code N" of `interop-service.json`'s prose to it; `interop-service.json`'s `verifiers`
  holds the ELSEWHERE verifier's verdicts and what `endSessionsOf` takes and refuses, which both
  sides' interop tests read; the runners play `stop`, pongs, reserved opcodes and an uncaptured
  `{name}` alike, and the C# codecs runner refuses an encoding it does not name.
- Every response on an HTTP server's path carries `Vary: Origin`, but HTTP's own 400.
- A preflight from an origin `origins` names, refused 405 `method-refused` and told, is answered;
  any other `OPTIONS` is still refused 405.
- On the TypeScript side, `IHTTPResponseLike` requires `setHeader`, which Node's responses have.
- `spec.md` 15.12 states the CORS answer, 15.6 a preflight in its order, its 204 and `vary: Origin`,
  and 15.12's fields rule HTTP's own 400 with none of the path's fields. `transports.json` adds four
  cases over HTTP, a listed origin's preflight and answers, a preflight judged before its origin,
  and an `OPTIONS` that is no preflight; its steps of HTTP's own 400 hold it to none of the path's
  fields, over HTTP and at a WebSocket's address, and an upgrade from a taken origin to none of
  CORS's.
- A listen over HTTP carries its cursor and its wait in the fields `bead-after` and `bead-wait`, at
  the connection's one URL, on both sides; a listen without `bead-after` is refused 400
  `malformed`, and no exchange's query is read. A page of another origin preflights its
  connection's opening, not every batch (spec 15.9; decision 0029).
- `bead-after`, `bead-wait`, `bead-listen` and `bead-sequence` are read as RFC 9651 Items, their
  parameters ignored.
- `spec.md` 15.9 states the listen's fields and their grammar, 15.8 `bead-listen` as an Item, 15.6's
  400 a listen without `bead-after`, and 15.12 a field value's ends and the preflight's
  `Access-Control-Allow-Headers`. `transports.json` writes every listen's counts in its fields and
  adds two cases over HTTP, a count in two field lines or as a list, and a listen without
  `bead-after` whatever its target holds; the case of a count that does not parse widens to RFC
  9651's grammar, its parameters ignored, and `bead-listen`'s case to a parameter.
- `spec.md` 13.8's key set is a clause of its own, 13.9, each of its rules an item, 13.9.1 to
  13.9.7, and 13.9 and 13.10 are 13.10 and 13.11; 15.2's order at a WebSocket's address is its
  items, 15.2.1 to 15.2.8, the stop's 503 the last. `conversations.json` and `transports.json` cite
  the item each entry plays, and name in their `$comment` both of the interop's files.
- A document's minor moves when an implementation that conforms to its last version must change to
  conform to this one (decision 0008); `spec.md` names the interop's blueprint and what its service
  does as files of its version; the companion moves by `spec.md`'s rule, under a version of its own;
  a blueprint matter of the interop's moves the spec's version, one of the builder alone the
  builder's (decision 0017).

- `--except <RULE>@<scope>` names a finding's subject of the rule's kind; a pointer is refused, and
  so is `--except WAIVER_UNUSED`. `SERVICE_SAME_HOOKS` finds once a hook, and `RESERVED_NO_DELETE`'s
  subject is the earlier's range, whatever part of it the current released.
- `generate` removes nothing unless `clean` is set; with it, a file of a kind beadc writes, read by
  its header in both targets, and prints each.
- Every C# file beadc writes opens with `#pragma warning disable CS0612, CS0618, BEAD0001`, and a
  TypeScript file that marks a declaration or names a deprecated message with `/* eslint-disable */`.
- The TypeScript side's service layer keeps each mapped member linked to its descriptor, so a
  deprecation reaches a notification, a command, a notifier, a resolver's key and a window.
- A `SERVICE_REVISION` reads a file's syntax, edition, features and `csharp_namespace`, and no other
  language's option.
- The blueprint schema holds `services[].proto.file` and `proto.messages[].file` to the path form of
  `proto.files[].path`.
- `init` takes buf's lower snake case alone, and writes `clean: true`.
- CI's `beadc breaking` step compares against the newest `vX.Y.Z` whose commit is not HEAD's, and
  fails on every warning; `tools/release.mjs tag` writes `ci.yml` without the waivers the release
  makes moot, and `prepare` on a hotfix without every waiver.
- `spec/codecs.proto` is edition 2023, and `Probe` gains a packed field, a repeated fixed32, a map
  and a delimited field, `counts`, `stamps`, `children` and `delimited`; a `proto` row's `read`
  gives each where it holds any, and how deep messages nest below it through each; `codecs.json`
  gains 20 `proto` payloads and excuses no side from a `proto` payload but
  `a string's leading U+FEFF`. Spec 17.9.3 counts a group and a map's entry as a message toward the
  depth bound.
- Generated code names `GENERATED_CODE_SUPPORTS_VERSION_3`, `GeneratedCode.SupportsVersion3`, and
  its `proto` codec checks a payload's records before its library reads them; a C# project that
  binds `proto` references `Bead.Protobuf`. The runtimes no longer carry version 2, so code
  generated before 0.4.0 must be regenerated.
- A client transport calls each listener of its `reconnect`, `Reconnect` on the C# side, within its
  guard, on both sides: a throw is reported through its `error`, the next listener is told and the
  reconnection goes on; `spec.md` 15.1 names a reconnection among the events it guards (decision
  0023).
- A server's transport, as the server gives it, carries `error` and `refusal` alike, so an
  application hears both through `server.transport`, `server.Transport`, whichever transport it
  built: `IServerTransportLike` gains `error` and `refusal`, and `IServerTransport` gains `Error`.
- A router tells its service manager the failure it answered a request with in its resolver's
  place: `IRouterLike` gains `answeredOf`, `AnsweredOf` on the C# side, which a router of the
  application's own implements (decision 0013).
- The DevTools panel shows a call a row, its envelopes beneath it, and Envelopes is a mode of
  Calls; a filter refused keeps the last that held, as debugging 6.9 keeps one given in place, the
  field marked and its reason said; a selection the filter or the client hides is let go with a
  word; the page's state stays apart from the records let go; and below 720 pixels the panel folds
  its detail under its list.
- The DevTools extension holds what every browser shares — the hook, the panel and its model, the
  wire's and the registry's readers, the messages — apart from Chrome's glue, in
  `implementations/typescript/devtools/chrome/`: its manifest, its bridge, its background, its
  DevTools page, and the panel's host made of Chrome's API.
- `requireSessionOrCredential`, `RequireSessionOrCredential`, is `shareLegBSession`,
  `ShareLegBSession`, named for what it lends: leg B's session, to every session of leg A's, at
  every destination. `spec/conversations.json`'s relay conversations that log in at the relay and present
  none through it name it, and its schema's `beforeRoute` is `requireCredential`, `shareLegBSession`
  or `requireSession`; the transports' relay cases present a `JWT`.
- **Breaking:** a call that needs no identity, and the call that renews a withdrawn default, present
  none, `{ scheme: NONE }`, `Credential.None`: once the default is withdrawn, one that gives no
  credential of its own fails before it goes, where it went out without one.
- `spec.md` 15.2 and 15.5 state that a client writes no `Origin`, a page's browser writing its own,
  as both sides' clients already do; a client of another library that writes its target as its
  `Origin` is refused under `hosts: ['*']` by a name `hosts` does not list (decision 0024).

### Removed

- `spec/uncited.txt`, `spec/debugging-uncited.txt` and `--write-uncited`, which the ledgers replace.
- `GENERATED_CODE_SUPPORTS_VERSION_2` and `GeneratedCode.SupportsVersion2`: the runtime no longer
  serves code generated before 0.4.0, which reads a `proto` payload unchecked (decision 0028).
- `isProxyTrusted`, `IsProxyTrusted`, which `trustedProxies` replaces; the loopback is trusted only
  when listed.

### Fixed

- Over HTTP/2, a request whose field value starts or ends with a space or a tab is malformed on both
  sides, its stream reset `PROTOCOL_ERROR` (RFC 9113 §8.2.1); the C# side took it and read the
  value padded.
- On the C# side, HTTP's own 400 at an HTTP server's path carries no `Cache-Control` nor
  `X-Content-Type-Options`, as the TypeScript side's, Node's and Kestrel's own never did.
- A `.proto` message marked `deprecated` no longer fails a C# consumer's build through beadc's file,
  nor a TypeScript consumer's lint.
- beadc makes its temporary folders, `breaking`'s and protoc's, under the project's `.beadc/` where a
  `beadc.yaml` is read, which `init`'s `.gitignore` and the repository's ignore.
- An earlier's root that holds no `.proto` is refused, named as its `beadc.yaml` names it, `git
archive` writing a submodule as an empty folder.
- An archive's pax `size` overrides its ustar size, as GNU tar and bsdtar read it; an empty or NUL
  path, and an entry over an earlier one, are refused.
- buf's finding on a deleted file is placed at the earlier's path, and a `buf:` waiver is held to the
  rules its category runs.
- `check` reads an extension's field, of a file or a message, nested or not, and names a map's field
  by its own name; a blueprint with no service, or a service with no procedure, is said in its words.
- A file-system error is one line, exit 2; a write makes its folder, and one that fails leaves no
  `.tmp` behind.
- `--against-ref`, given to beadc on Node, is refused, naming the pipe that does its work.
- `init` names the cause of a file Windows PowerShell's `>` wrote, and the README labels its pwsh
  block.
- `spec.md` states what was left to a reader: a listener's return and its `error` listener are their
  platform's (15.1, decision 0023); a server's stop (15.1, 15.3); the 503 of an upgrade once a stop
  began closes its connection and is told, as the other refusals at a WebSocket's address (15.2); a
  client may wait what a `Retry-After` asks, which Bead's own clients do not read (15.7); what the
  HTTP connection's token is worth in the clear, TLS off the machine being the deployment's (15.4,
  decision 0020); the side sending a result's transfer reports its stall (12.7); BCP 14's key words,
  verbatim, and "is never" for what "may not" forbade; the core rules of RFC 5234 in every grammar,
  the filter's terminals Unicode scalar values; 9.10 beside 9.4 in 15.1, and records 0022 and 0026
  in the index.
- `debugging.md` 8.1 names where its families part from OpenTelemetry's RPC conventions, and the
  shape their `_handled_total` families take; each of its references to a unit of `spec.md` names
  it.
- The C# exposition reads each series' counts once, its handled before its started, and writes the
  series' lines from that reading, so its `_count` is the sum of its handled counts and its started
  never below them at every exposition; `debugging.md` 8.5 and 11.2 state each series at one
  reading, and across series each at its own instant (decision 0013).
- The trace tells the failure a router answered in the resolver's place: a `tx` step whose request
  its router already answered, its subscription's queue past its bounds, carries the
  `CAPACITY_EXCEEDED` it answered, where it told an answer with no error (`debugging.md` 4.2;
  decision 0013).
- A registry counts a service declared at a second revision into its series, where it refused it:
  `spec.md` 16.7's MUST holds one name an address and one address a name, its SHOULD one revision a
  service, and `debugging.md` 7.3 no longer refuses `another revision of its service`, its
  `past the ceiling` now 7.3.3. `metrics.json` plays a service at three revisions on three routers,
  and its schema drops the reason (decision 0017).

### Security

- A server takes, besides the hosts it lists, only `localhost`, the names under `.localhost` and IP
  literals, over HTTP and at a WebSocket's address, on both sides. A page that rebinds its name to a
  server's address is refused 403 `host-refused`, as is a request that names no host. A server
  reached by a name, a public one, one behind a proxy that keeps the `Host`, or a service reached by
  its in-cluster name, now names it in `hosts`, or refuses it. The refusal is told on the wire, by
  every client that can read it, and by the server's `refusal` event; a page's WebSocket sees only
  its close.
- A server is no longer reachable from the network by default: it listens on the loopback.
- A WebSocket server no longer takes two sockets from one address and port, to two of its addresses,
  as one connection: each is its own, in its own session, and a stop closes both, 1001.
- No HTTP answer carries `Access-Control-Allow-Credentials`, so no cookie goes across origins, and a
  page of an origin no `origins` names reads nothing. A page of the public network reaching a server
  on the loopback or a private address needs, besides, the permission its browser asks of its user.
- A server's relay admits by default only a credential it forwards, `requireCredential`,
  `RequireCredential`: a call presenting none or `OPAQUE` is refused `ACCESS_DENIED`, its detail
  naming the default, where any requester in a session at the relay ran at the destination in leg
  B's session. A relay whose requesters log in at it gives a `beforeRoute` that checks the
  destination against the requester's session (spec 14.3, 14.7; decision 0019).
- `origins`, `Origins`, refuses `null` as the transport is built, as it refuses `*`: a browser sends
  it for every page that has no origin of its own, a sandboxed frame of any site among them, which
  naming it let drive the server and read every answer (spec 15.12; decisions 0024, 0027).
- An HTTP server believes `X-Forwarded-For` from the proxies it is told of alone, `trustedProxies`,
  `TrustedProxies`, each an address or a network (RFC 4632, RFC 4291), refused as built otherwise, a
  network of prefix 0 among them, the field walked from the right past each of them, each entry read
  in RFC 7239's node forms and held in one form; a proxy off the loopback, a container's or an
  ingress, was ignored under `isProxyTrusted`, every client behind it one address, refused 503 past
  64 (spec 15.12; decision 0030).
- Under `hosts: ['*']`, a server's own origin is no longer its request's authority: a page that
  rebinds its name to the server's address, which `*` takes, was its own origin by that same `Host`,
  and is now refused 403 `origin-refused`; a page of the application's own under `*` names its host
  in `hosts` or its origin in `origins` (spec 15.2, 15.12; decision 0024).
- A client whose default credential was withdrawn fails before it goes each call that would present
  it, `SESSION_REQUIRED`, until its application gives one again, or none, where it presented none
  and ran in its connection's session, or in none, in silence; a call that gives its own credential,
  or none, goes (spec 13.4; decision 0010).

## [0.3.0] - 2026-10-12

### Added

- `.claude/workflows/`: three workflows launched by name, a round of the Tenth Man, an implementation
  on both sides with its integration and a commit plan, and an adversarial review by lens.
- `tools/check-format.mjs`, the root's files in the layout the TypeScript side's formatter gives
  them, `beadc.yaml` among them: CI runs it, and the pre-commit hook over the staged files.
- `spec/interop-blueprint.json`, the interop service's API in the builder's format,
  `bead-blueprint/1`, under `spec/schemas/bead-blueprint.schema.json`: its service's id and
  revision, and each procedure's id, kind, bindings, admission and failures. `spec/check.py` holds
  it to its schema and its form, its members and its arrays in their order, and
  `interop-service.json` to its procedures; `--write-blueprints` lays it out (decision 0022).
- `builder/`, the builder `beadc`, on Node with a toolchain of its own: `bead/options.proto`,
  whose extensions take 58500 until their first publication takes a number of protobuf's global
  registry; a front end that compiles a `.proto` with buf and resolves it into a blueprint;
  `beadc check`, which refuses a `.proto` or a blueprint by rule name, section 16's identities
  among its rules; `beadc blueprint`, which writes a blueprint in its form and, with `--check`,
  holds one to it; `beadc version`. The interop's `.proto` is its fixture, whose blueprint is
  `spec/interop-blueprint.json` byte for byte; CI's `builder` job runs its tests on Linux and on
  Windows (decision 0022).
- `beadc generate`, the TypeScript target: from a blueprint, a `<name>_bead.ts` for each service,
  its descriptors, its catalogue, a server class where only resolvers are written, a client class
  holding a requester of each procedure by its name, and the types of its hooks and its windows,
  `<Name>Admissions` and `<Name>Windows`, over the service layer of
  `@francisdesjardins/bead/service`, with protoc-gen-es's messages where a binding is `proto`;
  `--check` writes nothing and fails on a difference (decision 0022).
- `beadc generate`'s C# target: from a blueprint, a `<Name>Bead.cs` for each service, its
  descriptors, its catalogue and a class of failures for each procedure that lists any, the records
  of its hooks and its windows, `<Name>Admissions` and `<Name>Windows`, a server class where only
  resolvers are written and a client class holding a requester of each procedure by its name, over
  the service layer of Bead.Core, every type qualified; protoc's C# messages from buf's set where a
  binding is `proto`, each file in its namespace's folder, protoc held to one pin,
  `builder/protoc.json`, which `builder/tools/fetch-protoc.mjs` fetches by its sha256 (decision
  0022).
- `generate` refuses two files it would write at one path, and leaves alone the files of a build's
  and a package manager's folders.
- `DESCRIPTION_TARGET`: `beadc check` refuses a description holding a character no XML
  documentation comment holds.
- `NAME_TARGET` refuses a procedure named `code`, a hook and a failure named as the C# class they
  sit in, and, on a `.proto`, a class a message or an enum of its C# namespace holds.
- The root's `beadc.yaml` generates each side's interop; CI's `builder` job holds both to it.
- `beadc wrapper` and `beadc init`: `init` writes a project, its `beadc.yaml`, a `.proto`,
  `buf.yaml`, the editor's copy of the options and the wrappers `beadc.sh` and `beadc.ps1`, which
  `wrapper` prints; the two wrappers run beadc's image as the caller, without a network, read-only,
  making one engine call from the arguments as each shell hands them (decision 0022).
- beadc's image, `builder/Dockerfile`: Node, beadc, buf, protoc-gen-es, protoc at its pin, the
  files of `spec/` it reads and the licence texts of what it adds, its tests run on the image
  itself; CI builds it on amd64 and arm64 and runs the wrappers against it (decision 0022).
- `examples/hello`, a project written as a consumer writes one: a `.proto` of `proto` messages, a
  procedure that notifies at a window of 1, a command, a catalogue and a hook, generated by beadc
  into a TypeScript and a C# half, each built with its messages beadc's or its own build's; CI's
  `examples` job plays each client against each server (decision 0022).
- A release moves an example's versions: its C# lock file's project range, held by
  `tools/check-versions.mjs`, the image its wrappers name and its blueprint's `specVersion`, which
  CI's `examples` job holds to beadc (decision 0008).
- `Error` on the C# side's `HttpTransportServer` and `HttpTransportClient`, as their WebSocket
  siblings have it.
- `beadc breaking`: a project held to its last release by id, in two categories, `WIRE` within
  `API`, the default: 20 rules of Bead's over the two blueprints, `SERVICE_SAME_HOOKS`,
  `NAME_NO_DELETE` and `SERVICE_REVISION` among them, `API` holding a service or a procedure gone
  even where `WIRE` passes it, deprecated, then its id reserved; and buf's over the messages of two
  buf images, each finding `buf:`-prefixed, its rules keyed by a service's or an rpc's name excepted;
  `--against` a folder, its committed blueprint read for Bead's rules, `-` for a tar on standard
  input, or a blueprint, `PROTO_SKIPPED` where a `.proto` side goes uncompared; `--except` waives a
  finding by its rule, scoped to its pointer or file. The wrappers' `--against-ref <ref>` pipes the
  project's `git archive` at that ref into the run. CI holds the interop's blueprint and
  `examples/hello` against the last release that carries a blueprint, from 0.3.0 (decisions 0017
  and 0022).
- The builder's `type-check` compiles the TypeScript goldens against `@bufbuild/protobuf` 2.13.0,
  the floor their header names, installed beside the pin as an npm alias that `version.test.ts`
  holds to `PROTOBUF_FLOOR`.
- `spec/conversations.json`: a name that holds an escape is read as its escapes say, whatever a
  payload of its shape read on another connection held.
- `spec/codecs.json`: protobuf's own refusals of a tag past 32 bits or of more than 5 bytes, of a
  length past 32 bits, of an unknown varint of 11 bytes and of a record past the end of its
  message; the support matrix states where protobuf-es, and where Google.Protobuf, reads what
  protobuf refuses.

### Changed

- The spec moves to 0.3.0 (`spec-v0.3.0`); its companion, `spec/debugging.md`, stays at 0.1.0.
- `spec/interop-service.json` states each procedure by its name alone, in the blueprint's order:
  the generators and both sides' interop read each procedure's ids and kind in the blueprint.
- `tools/release.mjs prepare` moves the version of every conformance file that repeats one, as
  `tools/check-versions.mjs` finds them, the interop's blueprint among them.
- The C# interop's `logout` refuses a call in a credential's session with the TypeScript side's
  detail, "a call in a credential's session ends no connection's session", which the interop
  holds both ways.
- `tools/check-versions.mjs` holds the builder's `package.json`, where the tree has one, at the
  product's version, and `tools/release.mjs prepare` moves it with the product's (decision 0008).
- The TypeScript side's interop is generated from `spec/interop-blueprint.json`:
  `interop/generated/interop_bead.ts`; its resolvers are written in `interop/handlers.ts` and its
  credentials in `interop/credentials.ts`, and `interop/offer.ts` is gone. Its lint refuses a service
  manager's accessor there.
- `tools/release.mjs prepare` moves the generated code's header to the release's versions.
- The service layer's options are typed by the service on both sides. The C# side's
  `ServiceServerOptions<TService>` takes the service's hooks as a record of one required member a
  hook, `IServiceAdmissions<TService>`, and `ServiceClientOptions<TService>` the windows of its
  procedures that notify as a record, `IServiceWindows<TService>`, in place of the records keyed by
  name: a hook left out does not compile, and a service written without beadc writes its records.
  `ServiceServer` takes its options in a constructor of their own, beside one that takes none. A
  hook that is no hook is refused on both sides. A client side takes its Bead client apart from its
  options, `createServiceClient(procedures, client, options)` and
  `new ServiceClient<TService>(procedures, client, options)`, the TypeScript side naming its options
  `IServiceClientOptions<S>` (decision 0018).
- The contract with generated code is at 2, `GENERATED_CODE_SUPPORTS_VERSION_2` and
  `GeneratedCode.SupportsVersion2`: generated code takes the layer's options typed by the service
  (decision 0018).
- The C# side's interop is generated from `spec/interop-blueprint.json`:
  `interop/Bead.Interop/Generated/InteropBead.cs`; its resolvers are written in
  `InteropHandlers.cs` and its credentials in `InteropCredentials.cs`, and `InteropService.cs` is
  gone. The banned-API analyzer refuses the service manager there, and `dotnet format` leaves the
  generated folders out.
- `spec.md` 15.1 calls each listener of a transport within a guard and reports what it throws;
  15.2, 15.3, 15.6 and 15.7 state what a stop answers what arrives as it runs.
- Spec 16.8 and 16.9: `beadc breaking` holds ids and names for life against the last release,
  and refuses a revision lowered, or left where the contract moved.
- `tools/release.mjs prepare` lists, among what it owes by hand, each `--except` of CI's
  `beadc breaking` step and each of decision 0006's gates owed that names the version it prepares.
- `spec.md` 15.6 gives the order in which a server judges a request at its path, the stop placed
  in it, and `spec/transports.json` plays it with two faults in one request; 15.7 answers the 404
  an exchange it would look up by a well-formed token; 15.5 refuses two `Authorization` fields on
  a `POST` that presents a token, a connect's being read by no one.
- `spec.md` 15.13 states two points open in this version: a server takes every host when `hosts`
  is not given, so a server a browser can reach names its hosts; and a WebSocket server can take
  two sockets from one address and port as one connection.

### Removed

- `spec/interop-service.json`'s `serviceId`, `serviceRevision`, `procedureId` and `offeredBy`: the
  interop's ids, revision and kinds are `spec/interop-blueprint.json`'s.
- `GENERATED_CODE_SUPPORTS_VERSION_1` and `GeneratedCode.SupportsVersion1`: the runtime no longer
  serves contract 1's code (decision 0018).

### Fixed

- The TypeScript side compiles under a consumer's `strict` without `exactOptionalPropertyTypes`:
  the WebSocket client's heartbeat guards the methods it calls by their value, which narrows them
  under either setting, where TS2722 refused its call.
- A catalogue's `is` narrows to `IListedFailureError<Name>`, the failure of that name, so a false
  answer leaves a `FailureError` one, to be asked of another name, where it narrowed it to `never`.
- beadc's refusal of a protoc missing or off its pin names the fix to whoever runs it, in a clone
  or not: protoc's release at the pin and `BEADC_PROTOC`, or beadc's image, and no path of the
  repository's.
- A release finishes with `--keepremote`, its branch kept on origin, and the one push `tag` prints
  deletes it, so nothing reaches origin before that push.
- A listener of a transport's events that throws changes nothing the transport does, on both
  implementations, server and client: the listeners after it are told, its connection is drawn,
  its message handed on, its close done, and its throw is reported through the transport's
  `error` with the connection. A throw no longer ends the Node process, nor answers 500 over the
  router's answer on the C# side.
- A stop over HTTP draws no connection and holds none from its start: a connect is refused 503
  `busy` with its `Retry-After`, and an exchange with a token is answered 404
  `connection-unknown`, as the stop answers each listen it holds.
- A WebSocket server refuses an upgrade its stop crossed 503 `busy` with its `Retry-After`,
  marked, on both implementations, where the TypeScript side left it unanswered and the C# side
  answered it bare, and closes going away a connection that registers as it stops.
- The C# side's server awaits its router's teardown as it disposes, and stops its transport even
  when that teardown throws; a server counts no close under way once disposed, on both
  implementations. The C# side's WebSocket connection settles its write pump and a close under way
  once the connection ends, its read begun or not, and observes the close it sends a message too
  big.
- The TypeScript side's HTTP server reads a `Content-Length` as the number its digits write: a
  connect or a listen whose length is `00` has no body, as RFC 9110 §8.6 reads it, where it was
  refused 400.
- The TypeScript side reads a JSON member name that holds an escape as its escapes say, in a
  payload and in a token's header and claims, where V8's `JSON.parse` could read it as the name
  of an earlier object of the same shape: a payload one connection sent changed how another's
  read, and a header's `crit` written with an escape could go unseen.

## [0.2.0] - 2026-10-07

### Added

- Badges in the README: CI on `main`, and the license.
- The conformance files' steps for time (decision 0011): `advance`, which steps the clock a side is
  given from due to due, `until` a timer armed on it, `wall`, which moves the wall clock alone, and
  each file's `wallClock`, where it starts; `spec/check.py` refuses an `advance` that no timer armed
  precedes.
- `specVersion` in each conformance file, repeating the version `spec/spec.md` states, and when it
  moves, in decision 0008.
- JSON Schemas for the conformance files, in `spec/schemas/`.
- `spec/check.py`, which the `spec` job runs after the regeneration, from dependencies locked with
  every hash in `spec/requirements.txt`: every file under its schema and every schema with its file,
  no key twice, one version across the spec and its files, one name to a vector or a conversation
  in its group, every group of vectors named by a section of the spec, which names no other, and a
  report of the groups each side's tests read, which fails on one a side does not.
- The units of `spec/spec.md` each vector and conversation checks, cited in its `clauses`: a clause,
  an item of its numbered list, a row of its table. `spec/uncited.txt` lists the units none cites,
  and `spec/check.py` fails when that list and the files disagree.
- Relays in the conversations, for section 14, across the connections a conversation opens, each
  step naming its own. The interop service's `register` and `unregister` register a caller's
  connection as a destination on the wire, and `interop-service.json` states what its relay admits.
- `spec/transports.json`, its schema and its generator: what a server of the interop service does at
  its HTTP transport's edge, which each side's tests play against their own server with a peer that
  writes HTTP/1.1 in exact octets, the bounds' defaults each side checks, and responses cut across
  reads that each side's reader reads alike; and a relay's leg B on a real transport: a destination
  over HTTP that does not listen, answered `DESTINATION_UNREACHABLE`, a request past its
  destination's outbox and a WebSocket that closes as leg B goes, each answered `DESTINATION_LOST`,
  since section 15.9 says that an envelope past an outbox is one its transport had.
- The WebSocket's cases in `spec/transports.json`, played with frames the peer writes itself: a
  message whole or in fragments, a text message reported, a message past its limit closed 1009, a
  clean close and a stop, and, on the real clock, the ping and the peer that leaves it unanswered.
- `spec/clocks.json`, its schema and its generator: what every side's test clock does when a case
  advances it — timers chained in one advance, a periodic timer across its periods and armed again as
  it is taken, timers due at once, the wall clock moved alone — which both sides play, so that
  `advance` means one thing in every file (decision 0011). Both test clocks refuse a timer for less
  than a millisecond or past the ceiling, and an advance within another.
- The first cases that advance the clock a server is given: in the transports' file, a call id
  buried 5 seconds, then handed on; in the conversations, a command past its 10 seconds, its call id
  reserved as long, an answer within dropped and one after reported `CALL_UNKNOWN`.
- The `spec` job regenerates `spec/transports.json` and `spec/clocks.json` too.
- Fifteen more cases that advance the clock a server is given. In the conversations: a request's
  transfer gone silent, `TRANSFER_STALLED`, and its call then held abandoned; a command waiting on
  its result's transfer, not its own time; a result that gets no credit; a relay's leg B past its
  destination's timeout. Over HTTP: the idle and the exchange timeouts; a listen held for its wait,
  and for the server's bound; a listen holding a connection's timeouts, with a session or none; the
  server's own timeout, by default and from a session's end; a session ending during a held listen.
  Over WebSocket: a session's timeout, its connection staying, and its connection's, each message
  starting it anew. `spec/check.py` holds an advance over a socket to the due its `until` named; the
  transports' file names the HTTP server's own `connectionInactivityTimeout` among its defaults and
  options, and the conversations' limits take a transfer's inactivity.
- Section 13.8 verifies a `JWT` one way, an access token of RFC 9068's profile, as RFC 8725
  recommends, and its verdicts are a group of vectors, `jwtVerdicts`: a token, a key, a time and an
  audience, taken or refused and why. Both sides verify it, on Web Crypto and on `ECDsa` and
  `HMACSHA256`, and play the group, its audience one or a set. A string a claim holds is of
  well-formed Unicode: an `aud`, a `sid` or a `sub` that holds a surrogate alone is no string, and
  an `aud` array holding one no array of strings, refused at its step on both sides.
- `spec/check.py` refuses a published test key outside `spec/`, the tests and the interop service:
  its parameters, or its thumbprint (RFC 7638), in any file git lists.
- A transport carries a credential beside an envelope, both ways, as one argument: on the TypeScript
  side, the message event's first argument and `send`'s are `{ data, credential }`; on the C# side,
  `TransportMessage` has its `Credential`. Over HTTP it is the `Authorization` field of the
  `POST /bead` that carries a request, as it came, its surrounding whitespace removed: an empty one
  carries none, and a `POST /bead` with two is refused 400, `malformed`. A router hands its resolver
  what a request's transport carried for an `ELSEWHERE` alone, on both sides: what came beside any
  other stays at the router (spec 14.2).
- A conversation names the token an answer announced, `token`, and writes it in a later send as
  `<name>`; a failure's detail is compared where a conversation gives one. A send says what its
  transport carried beside it, `carried`, and so does a request leg B sends; a connection may carry
  no credential, `carries`, or reach off the machine in the clear, `secure`; a conversation may set
  its server's relay, `relay`; and a request expected names the credential it presents.
- A credential's session (decision 0010, sections 13.9 and 13.10): a `JWT` a side verifies, or an
  `ELSEWHERE` its verifier holds, runs its call in a session of its own, named by a record — its
  issuer with its `sid`, else with its `sub`, or its verifier's `id` — and kept per connection while
  it bounds a subscription, its end timed on the clock the side is given, the wall clock read again
  at each step and a timer of 2³¹ − 1 ms at most armed toward it. A credential renewed under the
  same identifier moves its end, and `endSession`, `EndSession`, ends it by its identifier on every
  connection that keeps it, and nothing else: a credential that still holds opens it anew;
  `endSessionsOf`, `EndSessionsOf`, ends every credential's session of an issuer, as when a key of
  its leaks. A connection holds one subscription per procedure and per session.
- `credentials`, `Credentials`, among a server's and a client's options: a `JWT`'s keys, each with
  its issuer and its algorithm, its audience, and a key set, given with the issuers it answers for
  and asked for those alone, when no key of a token's issuer names its `kid`, once a minute at most
  for an issuer, with a signal its deadline aborts: its answer is held ten minutes, an ask under way
  is shared, a `kid` that comes while its issuer's minute runs waits for the ask its deadline lets
  go, a token without a `kid` waits on its issuer's keys while none serve, keys of one issuer and
  one material, by their RFC 7638 thumbprint, count as one key, the first in the order searched, so
  a key set that answers again a key the application gave refuses none of the tokens that name it by
  its `kid`, nor one without a `kid` when it answers no other key of that issuer, and at most
  `maximumWaitingCalls`, `MaximumWaitingCalls`, 64 by default, wait for an issuer's deadline at
  once, one past them refused `CAPACITY_EXCEEDED`, which section 8.2 says, as it says a requester's
  call with no call id free; and an `ELSEWHERE`'s verifier, `verify`, `Verify`, given what the
  transport carried and the call's signal. A side given a `JWT`'s keys holds its limits to 1,024
  bytes at least (section 12.2), and keys or a key set given without an audience are refused as the
  side is built. A `JWT`'s verdict reads the wall clock once its signature has verified.
- A client's credential, `credential`, `Credential`, by default and per call: `NONE`, `OPAQUE`, a
  `JWT` or an `ELSEWHERE`. A default withdrawn once a call that presented it is refused
  `SESSION_REQUIRED`, while it is still, by value, the credential that call presented, tells its
  application, `credentialWithdrawn`, `CredentialWithdrawn`; a failure that ends a subscription its
  server had answered withdraws nothing, over HTTP even when it overtakes that answer in a listen's
  batch, which the failure says, `mayOvertake`, `MayOvertake`; a call presenting an `ELSEWHERE` over
  a transport that carries none, or a bearer credential in the clear off the machine, fails before
  it goes, `DESTINATION_UNREACHABLE`, as does a server's command over HTTP; a call that asks for
  `OPAQUE` while its client knows no session fails before it goes, `SESSION_REQUIRED`, and withdraws
  nothing. Section 13.4 names the IPv6 loopback as a URL writes it, `[::1]`, and takes a `localhost`
  name on the loopback without resolving it, as Secure Contexts does; both sides read a loopback
  host by the WHATWG URL Standard's host parser, so `127.0.0.1.` is on the loopback, and a host
  followed by a space is not. A transport says whether it carries a credential and whether it is
  secure, `carriesCredential` and `isSecure`, on both sides, and a server's transport may be told
  what stands in front of it, `secure`, `Secure`: TLS terminated before it, or a proxy in the clear.
- A relay forwards a credential, and its destination verifies it (section 14): its default
  admission is `requireSessionOrCredential`, `RequireSessionOrCredential`, and an admission never
  answers `SESSION_REQUIRED` to a call that presented a credential, but `ACCESS_DENIED`, so its
  client keeps a credential that may hold; a destination is
  registered with the audience it verifies; `verifies`, `Verifies`, has the relay verify what it
  forwards against its destinations' audiences; a `JWT` crosses with its same bytes to a destination
  of its audience, an `ELSEWHERE` moves to leg B's transport, and a call the relay cannot so forward
  is refused `DESTINATION_UNREACHABLE` at a step of its own, 14.3's fifth; leg B's header counts its
  credential, at the sixth; a `JWT` and an `ELSEWHERE` a relay forwards without verifying resolve to
  no session in a later turn, as section 9.2's do: a call presenting none that came after one may be
  taken first. A `JWT`, and an `ELSEWHERE` its transport carried, pass the default admission of a
  relay that does not verify on their scheme alone, and learn which destinations exist; a
  conversation plays the `ELSEWHERE`.
- The interop service verifies a `JWT` under two issuers' published test keys and a key set's third,
  and an `ELSEWHERE` of its own auth-scheme, `Interop`; `endSession` ends a credential's session by
  its identifier, and `endSessionsOf` an issuer's, `register` takes the audience its destination
  verifies, and `ticks` and `tick` hold per session. The vectors, the conversations and the
  transports' cases this release plays are counted in `docs/support.md`.
- `spec/durations.json`, its schema and its generator (decision 0014): what each of the 21 places
  that take a duration an application gives a side makes of each of 19 inputs, by each of the 31
  ways its surface takes it — held, at once, never, its default, or refused and why — which each
  side plays in one harness, through one helper that alone reads the file. The generator plays both
  platforms' conversions, JavaScript's arithmetic and .NET's truncation to ticks, and fails on an
  outcome either reaches otherwise unless it crosses a row of the support matrix, and on an input
  in seconds within a tick of a half. `spec/check.py` holds every place to an outcome for each
  input, to the clauses it observes and nothing else, and to a harness on each side that names it;
  a `differs` names a row that names its entry between backticks, and moves to
  `common.schema.json`; the `spec` job regenerates the file, and the bounds' defaults it shares with
  the transports' file come from one module of the generators. Section 1.4 refuses a value that is
  no number, and says what a delay is: a wait before an act — a pause, a reconnection's wait, the
  `wait` a client's listens ask — never without end; section 15.12 says that a client times its own
  inactivity by `inactivityTimeout`, 5 minutes by default, which section 15.10 names; section 15.9
  reads a listen's `after` and `wait` as counts, 0 when left out, one to fifteen ASCII digits
  otherwise; section 1 names its file. The support matrix gains three rows — a duration finer than
  a tick and a duration that is not a number, platform, and a reconnection's delay given as a
  number, open — and the rows of -1 ms and of the Web Worker name what of the file crosses them.
- `spec/debugging.md`, the spec's companion (decision 0013), at version 0.1.0 of its own: what a
  side traces, filters and counts beside the wire, which a constrained profile may leave out and
  still conform to the wire. It states the trace of calls and of envelopes, each step of a call
  naming its call, and an answer that did not go told with why beside it, a step's payloads the
  call's own, which no listener changes; a listener's error, which never changes a call; the cost
  while nobody listens, and two build switches; the debug filter's grammar in ABNF, in ASCII alone,
  and its refusals by reason, a filter given as a function that gives none keeping every event, and
  none of its failures reported; and a registry of metrics, its declarations, each refused for the
  first reason that applies, its ceiling, nine families under OpenTelemetry's RPC names, `bead` for
  `rpc`, every series made at 0, a subscription dropped counted at either end under the code of the
  failure that ended it, whatever its code, as spec 11.7 lets an application end one with the
  failure it chooses, the router's gates and every exit of a call, A66's buckets in whole
  microseconds with each `le` OpenMetrics' canonical number, and its exposition's bytes in the
  Prometheus text format 0.0.4. It names spec sections 16 and 17 where it reads a name: no procedure
  is named `_OTHER`, and every procedure's name is a pattern a debug filter reads. A side that
  carries the protocol whole is one built with neither of its two switches, which a constrained
  profile uses to leave out what it does not build, and a listener is synchronous. Sections 6 to 12
  name the file that checks each, and the support matrix the twin tests that hold what a test can of
  sections 1 to 5. `spec/spec.md` says where it stands beside it, and decision 0008's spec axis
  carries its version, which moves as the spec's does, a release whose companion moved tagging
  `debugging-v` and that version.
- `spec/debug-filters.json` and `spec/metrics.json`, their schemas and their generators, each
  repeating the companion's version as its `debuggingVersion`: 52 filters, what each reads as and
  keeps of fixed calls and envelopes, or its refusal's reason and what it names, and 6 filters given
  as functions, event by event, an entry naming a character holding it, which its generator checks,
  writing every character outside ASCII as its escape; 24 expositions, a registry's text byte for
  byte, and 50 exits, the interop service's conversations played by a server given a registry, a
  `counted` step listing the series each step moved. `spec/check.py` holds the companion's version,
  its units, which `spec/debugging-uncited.txt` lists where none cites them, and the lines naming
  its files; reads each exposition as 0.0.4, its families, its help and its buckets the companion's,
  each `_count` the sum of its handled counts, none started below handled; and requires each side's
  tests to read both files. The `spec` job regenerates them.
- A metrics registry on each side (decision 0013), `createMetricsRegistry` and `MetricsRegistry`,
  which a router given it as its `metricsRegistry`, `MetricsRegistry`, counts into at its gates, and
  which every client and server passes on to the router it builds; one given to two routers sums
  them. It counts what its side declares, each series made at 0 as its procedure is declared: a
  resolver as it is registered, a notification as it is registered, and a requester as it is made,
  through its router's `declareRequester`, `DeclareRequester`, whose series each of its calls
  carries to its router's request as `series`, `Series`. A declaration of an address the registry
  holds under another name, of a name its service holds at another address, its ASCII letters
  compared in either case as section 16 compares names, of its service at another revision than the
  one it holds, `another revision of its service`, or past `maximumProcedures`,
  `MaximumProcedures`, 1,000 by default, is refused as it is made, a `ProgrammerError` and an
  `ArgumentException`; `spec/metrics.json` pins each refusal, and the TypeScript side's
  `DeclaredProcedure` carries `serviceRevision`. Its exposition, `exposition()` and `Exposition()`,
  writes its nine families in the Prometheus text format 0.0.4 and gives its media type with it,
  `{ contentType, text }` and `MetricsExposition(ContentType, Text)`, for an application to serve at
  `/metrics` or append to its own 0.0.4 scrape: Bead opens no port.
- A page's DevTools hook (decision 0015): a client built in a page announces itself to the hook a
  DevTools extension defines under `Symbol.for('@francisdesjardins/bead/devtools-hook')`,
  `DEVTOOLS_HOOK_KEY`, handing it a source of protocol 1 — its `debug` events while the extension
  watches, and its registry's exposition, never the client or its credential — and attaches nothing
  until it is watched; `devtools: false` among a client's options refuses. A hook that is none, or
  whose read or whose `register` throws, is ignored, the client built all the same.
- The DevTools extension, Chrome's first, in `implementations/typescript/devtools/` (decision
  0015): `yarn devtools:build` builds it unpacked, and a Bead panel shows the calls, each by its
  call id and its connection, and envelopes of each client the page announced, filtered by client
  and by the package's own filter, what their registries count, and, for a page with no hook, the
  HTTP transport's exchanges the Network panel saw, read with the package's codec.
  `yarn test:devtools` tests it in Chromium, and CI runs it.
- The demo's servers count into one registry, which `/metrics` serves beside `/health`, on this
  machine alone, and the `metrics` procedure over Bead, on every transport, the worker's server's
  own included; the page's client counts into one of its own. A Metrics panel shows both, a line a
  procedure — the calls made or answered, those in flight, their median and p95, and what did not
  end in a result — and each exposition as a scrape reads it; the Server panel, the calls answered,
  their mean and a median estimated within its bucket. The reads, `stats` and `metrics`, are left
  out of the logs and of those counts.
- Spec section 16, the identity rules (decision 0017): a service's id and a procedure's from 1 to
  65,535, service 0 the protocol's; a service's revision from 1 to 2³¹ − 1, 0 meaning unknown and
  never declared; a procedure's name, in ABNF, a lower-case ASCII letter then 62 ASCII letters or
  digits at most, read whole, a character at a time, never by a platform's regular expression or
  case mapping; two names one when equal once each ASCII upper-case letter is read as its lower-case
  one; one name an address and one revision a service where a side counts; ids and names for life
  within a service, and a revision counting its contract's releases, as SHOULDs the builder's
  `beadc breaking` is to hold, a gate decision 0006 owes. `spec/identities.json`, its schema and its
  generator, `make_identities.py`, pin what a router refuses with no memory: 31 names and 28 ids and
  revisions, each declared every way a side declares, and 8 folds. Both sides play it,
  `identities.test.ts` and `IdentitiesTests`, the C# side excused from the 17 inputs no `ushort` or
  `int` holds, a platform row of the support matrix, "An id or a revision no C# type holds".
  `common.schema.json` gains the ids, the revision and the name, which `interop-service.schema.json`
  takes.
- Spec section 17, payloads (decision 0016): `raw`, its bytes; `text`, UTF-8 read strictly, its
  leading U+FEFF kept; `json`, one JSON text in UTF-8 read as I-JSON (RFC 7493), a noncharacter
  taken, nested 64 deep at most, each number the double nearest it, one of magnitude 2⁻¹⁰⁷⁵ or less,
  half the smallest positive double, read as 0, and written in the canonical form of the JSON
  Canonicalization Scheme (RFC 8785): one value, one sequence of bytes, from every language.
  `spec/codecs.json`, its schema and its generator, `make_codecs.py`, pin payloads read and values
  written, RFC 8785's Appendix B among them: the bytes written back, or refused and why. Both sides
  play it, `codecs.test.ts` and `CodecsTests`, through each runtime's codecs,
  `router/shared/payloads.ts` and `Bead.Core`'s `Payloads`, which the interop's serializers delegate
  to, and which the service layer makes public. A platform row of the support matrix, "A value a
  side's type cannot hold", excuses the TypeScript side from an object naming a member twice and the
  C# side from `NaN` and `Infinity`. Eight conversations play it over the wire, a payload echoed in
  its own characters, one echoed in its canonical form, and six answered `PAYLOAD_UNDECODABLE`. The
  interop gains a case each way, a value outside ASCII, its members in another order, echoed equal.
- `spec/check.py` holds both new files: each under its schema, a name once in its group, every unit
  an entry cites one of the spec's, a `differs` naming a row of the support matrix that names the
  file and the entry, the `_Identities:` and `_Codecs:` lines naming files of `spec/`, and each
  side's tests reading both. The `spec` job regenerates them.
- Spec 8.3, an open point of this version: nothing bounds the calls a peer holds open over a
  WebSocket or a Web Worker; the support matrix gives it a row.

- Decision 0021: a topic-based publish/subscribe broker is one more transport, and Bead is never a
  network of its own. It routes nothing past one relay and shares no session's state between
  servers; a broker's transport is one core in each implementation and one adapter a broker, and
  what it owes is decided with it.
- The service layer (decision 0018), which generated code is a thin shell over, in each runtime:
  a procedure's typed descriptor, `requestOf` and `commandOf`, and `RequestProcedure<…>` and
  `CommandProcedure<…>` with their `ProcedureBindings`, holding its procedure, its admission rule,
  its failures and its payloads' codecs; the server side of a service, `createServiceServer` and
  `ServiceServer<TService, TData>`, whose `on` registers a resolver before or after `offer`, which
  binds every resolver to one Bead server, once, with `command`, `notify` and
  `proceduresWithoutResolver`, and `CommandOf`, `NotifierOf` and `ProceduresWithoutResolver`; the
  client side, `createServiceClient` and `ServiceClient<TService>`, a requester of each procedure
  its server answers and a notification of each that notifies, made as it is built at the windows
  its caller gives, and `on` for the commands it answers. An admission rule is `none`, `session` or
  a hook by name, `AdmissionRule`, and a hook is data, `{ admits, detail }` and `AdmissionHook`,
  refused `ACCESS_DENIED` with its detail; a hook named and not given, or given and not named, is
  refused as the layer is built. A service's failures are a catalogue, `failuresOf` and
  `FailureCatalogue`, and a resolver answers the ones its procedure lists: on the C# side a failure
  class per procedure, `NoFailure` for one that lists none, `AdmissionFailure` for a refusal; on the
  TypeScript side a code no procedure lists, which only a cast reaches, is sent as written and
  reported. A descriptor's `validate`, `Validate`, which throws on a request its rules refuse, is
  called before the resolver, and before the encode on a client whose options say `validates`,
  `Validates`. The TypeScript
  side's entry `@francisdesjardins/bead/service` exports it all, which a generated file imports
  alone; the constant of the contract with generated code is `GENERATED_CODE_SUPPORTS_VERSION_1`
  and `GeneratedCode.SupportsVersion1`.
- A procedure's kind, `procedureKind` and `ProcedureKind`, `ProcedureKind`'s `request`, `notifies`
  or `command`, never its envelopes' kind, which each router checks as the procedure is declared, by
  the way it is declared, after its identity: spec 16.10's third reason, `against its kind`, and
  16.11, what each way takes. A procedure that states none is taken every way. `spec/identities.json`
  gains a sixth way, a server's resolver that notifies, and a group of 6 procedure kinds, which both
  sides play each way. A procedure the TypeScript side hands out as a function carries its
  procedure's members as its own, none of them a function's.
- The payload codecs, public: `IPayloadCodec`, `PAYLOAD_CODECS` and `payloadCodecOf` on the
  TypeScript side, a `json` value read as `JsonValue` and written as `unknown`; `IPayloadCodec<T>`
  and `PayloadCodecs`, with `Raw`, `Text`, `Json` and `Of`, on the C# side. `payloadCodecOf` and
  `PayloadCodecs.Of` make a codec of two functions, a protobuf message's from its stock library's.
- Spec section 17.9, `proto`: a protobuf message in protobuf's binary wire format, read and written
  through each side's stock library, Bead stating four things of its own: what does not decode does
  not read, an empty payload is the message with no field set, a reader refuses a message nested
  more than 100 deep below the top one and sets that bound in its library, and a string's leading
  U+FEFF is a character of it. `spec/codecs.proto` holds the fixed message, `Probe`;
  `spec/codecs.json` gains 28 `proto` payloads, with the fields each reads, and 6 values, its schema
  the reasons `not its message` and `nested past 100`; and `spec/check.py` holds every `.proto` of
  `spec/` named by the spec, and every encoding section 17 states played. The TypeScript side
  generates `Probe` with protoc-gen-es run by buf, its output committed and held to its generator by
  `yarn check`; the C# test project with Grpc.Tools, beside Google.Protobuf. The support matrix
  gains an open row, a string's leading U+FEFF, which protobuf-es strips, and three platform rows: a
  proto field at a wire type not its own, a proto string no string holds given to a writer, and a
  failure its procedure does not list.
- On the C# side, `IBeadServer<TData>`, which `Server<TData>`, `WebSocketServer<TData>` and
  `HttpServer<TData>` implement, the last two gaining `RequireSessionOrCredential`, and `IClient`,
  which `WebSocketClient` and `BeadHttpClient` implement; and `FailureException`'s `IsApplication`
  and `IsProtocol`, the TypeScript side's `isApplication` and `isProtocol`.
- `bead/options-last`, the TypeScript side's oxlint JS plugin, `tools/oxlint-plugin.mjs`, at `error`:
  past `max-params`'s count, it judges what a third parameter may be, the elements of a rest tuple,
  a type's signatures and an event's values, and lists each exception of today with its reason;
  `yarn check` holds it to its cases.
- Each step of the trace of calls names its call, `callId` and `connectionHandle`, on both sides
  (decision 0013): a call made once its router drew its id; a call refused before, and a
  notification, name none. A router's `request` takes an `onCallId`.
- `tools/release.mjs`, which moves every version in a release commit, the C# lock files' project
  ranges included, dates the CHANGELOG, and tags the spec and its companion beside the product
  after the finish; and `tools/check-versions.mjs`, in CI's `commits` job, which holds that every
  version agrees with itself, that a released section of the CHANGELOG stays as shipped, and that a
  release moves each version its changes owe, dates its section, and tags its documents where they
  belong (decision 0008). With them come the root's tools' own tests, in Node's runner.

### Changed

- The spec moves to 0.2.0 (`spec-v0.2.0`), and its companion, `spec/debugging.md`, is first released
  at 0.1.0 (`debugging-v0.1.0`). Layout `0xA1` is revised in place: the CREDENTIAL block takes the
  SESSION block's bit, so a 0.1.0 peer and a 0.2.0 peer refuse each other's envelopes that carry a
  credential, `ENVELOPE_MALFORMED`.
- The decision records state what holds and where Bead goes: their index groups them by theme under
  its rules and names, under "Where Bead goes", the parts the records bind before the repository
  holds them; 0001's relay is decision 0019 and the connection HTTP draws decision 0020; the rule of
  a duration moves from 0011 to 0014; 0006 keeps its table as rule and job, with its gates owed;
  0004 states the frame every file of entries keeps, and what each file holds besides stays its own
  record's; the spec and its companion name, in their preambles, the record behind each section;
  each Tenth Man section keeps its rounds in order, each answer the one that holds; and the C# side
  has a README of its layout and its modules. A gate in CI's `commits` job,
  `tools/check-links.mjs`, holds every relative link of the repository's Markdown, and its anchor,
  to a file or a heading that exists.
- The parameter rule takes an options object after two parameters, as Deno's style guide counts them,
  held by `max-params` at 3 and `bead/options-last` on the TypeScript side, and by review.
  `resolveRequestOptions` takes its defaults first, `RequestDefaults`, and the call's options last.
- The SESSION block gives way to the CREDENTIAL block (decision 0010): bit `0x08`, the header's last
  block, a credential scheme on 2 bytes — `NONE`, `OPAQUE`, `JWT`, `ELSEWHERE`, or one to come — its
  length on 2, its bytes padded to a word, so a header holds 1,020 bytes; `0x01` is kept for a block
  to come. An answer announces its connection's session as `OPAQUE`, 20 bytes, or its end as `NONE`,
  and a side counts 20 where it counted 16. Both sides name it `credential`, `Credential`, where they
  said `sessionToken`, and a trace carries its scheme alone; the C# side's `HeaderBytesOf` refuses a
  credential its kind does not take, as its writer and the TypeScript side's do.
- A request runs in its call's session (decision 0010, section 9.2, step 5): a credential scheme the
  side takes none of is refused `CREDENTIAL_UNSUPPORTED`, the admission block's new code 36, its
  detail naming the schemes the side takes; then its credential resolves — none to its connection's
  session, `OPAQUE` to it when the token is that session's, compared in constant time — and a
  credential that does not hold is refused `SESSION_REQUIRED`, whatever its procedure requires; then
  its admission decides. The router asks `sessionOf`, `SessionOf`, once per request, with its call's
  signal, past its call id held and before `beforeRequest`; the call's session, `session`,
  `Session`, reaches the admission and the resolver, and `requireSession`, `RequireSession`, tests
  it, never the connection's. A client presents `OPAQUE`, the session it learned, on a call that asks
  for it among its options, `credential`, `Credential`, and never by default. A notification's
  filter is given the session a subscription is held in, its subscriber's `identifier`; on the
  TypeScript side `sessionOf` takes its request and its signal apart, and on the C# side
  `Credential.Elsewhere` is a method, `JwtKey` and `JwtAlgorithm` are public, and
  `DropSubscriptions` ends the subscriptions of a connection's own session alone.
- A transfer's opening carries one byte of its payload at least: one without is refused
  `CHUNK_INVALID`, and a requester whose header, its `TRANSFER` block added, leaves it none or
  passes 1,020 bytes fails before it goes, `PAYLOAD_TOO_LARGE`: a `JWT` of 997 bytes or more, 993
  beside a destination, goes whole only, and a credential no header of its request holds is a
  programmer's error, before the call starts. An opening gets no credit before its credential
  resolves and its admission settles.
- The interop service's `whoami` answers from its call's session, and `login` opens its
  connection's session whatever its call presents.
- The demo's tokens are access tokens of RFC 9068's profile, typed `at+jwt` and signed HS256: the
  page presents its token as a `JWT` on every call, the servers verify it through their
  `credentials`, `whoami` answers the call's session and `logout` ends it; `DEMO_KEY` gives the
  demo its key, in base64url, 32 bytes at least, and a key published with its RFC is refused.
- A listen held over HTTP holds its connection's timeouts — the server's own, and a session's
  connection timeout — silence counting anew from its end, by a new optional event of the
  transport's, `listen` and `Listen`; a session's session timeout and `lastActivity` count messages
  alone. A connection whose session ended takes the server's own connection timeout, counted from
  that end, where it kept the session's; a session stored without its timeouts holds both without
  end, where it held 600 ms and 30 s (decision 0012). The server's gauges count `listening`, the C#
  session manager gains `ResetConnectionInactivityTimeout` and `ResetSessionInactivityTimeout`, and
  section 15.12 names the HTTP server's own `connectionInactivityTimeout`, 30 s; section 13.7 says
  that a timeout neither the application nor its transport gives is without end.
- The interop service's `login` takes `sessionTimeout` and `connectionTimeout`, and `register`'s
  timeout is held as every duration is.
- Every layer of both sides takes its time from a clock it is given, exposes it, and refuses one
  that differs from the clock of the layer beneath it (decision 0011): `Clock`, a `TimeProvider`,
  where the C# side's options said `Time`; `clock`, the part of the globals Bead calls, on the
  TypeScript side, the platform's by default. What bounds a platform's own close or stop, and a
  WebSocket's ping, stay on the real clock.
- Every duration an application gives a side — a timeout, a delay, a limit, a bound — is held as a
  whole number of milliseconds from 1 to 2³¹ − 1, as section 1.4 now states: a fraction is rounded
  to the nearest, a half up, and one under a millisecond or past the ceiling is refused, and on the
  TypeScript side `NaN` and a non-number, in the same words on both sides, by one assertion a side,
  `assertHeld` and `Clocks.AssertHeld`, beside `LONGEST_TIMER` and `Clocks.LongestTimer`. A timeout
  or a bound refuses 0, where a call's and a connect's waited without end, a reservation and a
  session took their default, the HTTP client's inactivity was lost at once and a close timeout cut
  at once: one left out is its default, and never is `Infinity` and `Timeout.InfiniteTimeSpan`
  alone, where its place takes it. A delay takes 0 as at once, and refuses never: a reconnection's
  delay of never retried at once. A session's timeouts may be left out, `number | undefined` and
  `TimeSpan?`, for the manager's default, as a C# session built without them now takes too; a
  service manager's default timeout is checked as it is built, and a call's own as the defaults are
  applied, so a call's trace shows the duration held, and a refused one fails before the trace and
  the deprecation event, `resolveRequestOptions` refusing it. The TypeScript session manager's
  `isArmable` goes.
- The TypeScript reconnection arms its wait before its tap hears it, as the C# one does, and refuses
  a delay before its tap hears it; a connect refused for its timeout leaves the TypeScript client
  as it was, uninitialized, its target kept for no reconnection, as the C# one does. The TypeScript
  WebSocket server's close timeout of `Infinity` waits without end, where Node took it for a
  millisecond. The C# side writes milliseconds in the invariant culture, in its refusals and in
  the failure details that go on the wire.
- A transport server client's last activity is `lastActivity`, milliseconds since the epoch, and
  `LastActivity`, a `DateTimeOffset`, each read from its clock; its event is `lastActivityChanged`
  and `LastActivityChanged`, and a session manager's update `updateLastActivity` and
  `UpdateLastActivity`. The TypeScript side's `timestamp()` and `ITimestamp` go.
- A trace tells `startedAt` and `duration`, flat on its event, where it told `timestamp: { event,
duration }`: on the C# side `StartedAt`, a `DateTimeOffset`, and `Duration`, a `TimeSpan?` in
  whole milliseconds, and `DebugTimestamp` goes. A notification's one step starts as it is sent or
  heard, and a failed notify tells its failure at that same start.
- The banned-API analyzer (RS0030) on the C# side, and oxlint's `no-restricted-globals` and
  `no-restricted-properties` on the TypeScript side, refuse the platform's clocks and timers; an
  exception is suppressed where it stands, with its reason.
- The TypeScript side's tests run on `@sinonjs/fake-timers`' `createClock()`, never installed on the
  globals, a development dependency; the C# side's harnesses on a clock of their own, which keeps
  its timers and fires them from due to due over a `FakeTimeProvider`'s readings.
- Section 15.10 says that a listen's inactivity timeout never reads the wall clock.

- The Tenth Man meets every change to what every language's tests answer to: the spec, its
  conformance files, their shape and their tooling, and the gates the implementations share.
- Spec 15.1: on a connection, a transport hands each envelope on once, in the order its side sent
  it, unless its section says otherwise, stating what may overtake and what a copy is; 15.9: over
  HTTP, a failure that ends a subscription may come before its call's result, which the client then
  reports as `CALL_UNKNOWN`. Every transport and both sides keep it as they are.
- The Tenth Man's objections are kept in the repository, in the record whose decision a change makes
  or changes, or whose Scope holds what it changes; 0007 holds the parameter rule's.
- The conversations' steps are named by who acts, `send` and `expect` where they said `in` and
  `out`; an expected failure gives the relays it crossed, and an expected command its flags, which
  both sides now compare.
- A failure's `hops` is `relays` on both sides, the spec's word, and its message says "through N
  relays".
- Both sides play the conformance files without retry.
- Section 15.12 names the HTTP transport's bounds in a table, and states the address a server takes
  from a proxy on its machine it trusts; section 15.3 names `maximumMessageBytes` and `heartbeat`.
- Section 15.4 says that a connect is of Bead's type, as both servers take it.
- Section 15.7 says that a request handed on is never refused, and that a cut which overtakes its
  200 head leaves its exchange lost; a transports' case may expect a status `orLost`.
- The traces are `spec/debugging.md`'s, sections 4 and 5, and built only for a listener (decision
  0013): while nobody listens, a call reads no clock and builds no step, no copy of its options or
  its payloads, and an envelope no redacted header, one check each. The TypeScript client's router
  tells each envelope with its connection, `server`, as the C# one does; the C# side's traced header
  carries its credential's scheme in place of its credential, as the TypeScript side's does, and
  `TracedEnvelope` is its connection and its header alone; a failed call's `rx` is its failure's
  code, scope and detail on both sides, where the C# side traced the whole failure.
- `isDebugging`, on the TypeScript service manager, where it said `debug`, beside the C# side's
  `IsDebugging`: `debug` is the event's name (decision 0003).
- The debug filter reads `spec/debugging.md`'s grammar, in ASCII alone, on both sides: a comma or
  ASCII white space parts two words, and U+0085, U+FEFF, U+00A0 or U+2028 no longer does; `*` runs
  across every line terminator; an ASCII letter matches itself in either case, and a name outside
  ASCII is compared as it is, where each platform folded its own case; `t(request)`,
  `t(command)` and `t(notification)` are taken, `r`, `c` and `n` their short forms; a word holding a
  parenthesis that is no selector is refused, `d(rx,tx)` among them, where it was kept in silence
  as two patterns that match nothing; a refusal names the word or the value as it was written,
  quoted as JSON writes a string; and a filter given whole is refused in the grammar's names.
- A listener's error goes to its router's error event, through a member both sides' routers gain,
  `report` and `Report`, through which a service manager reports what its trace's listener threw,
  with the call's connection on a server; the C# core's port reports with no connection what
  belongs to none.
- A router takes a call it makes in one order, on both sides (`spec/debugging.md` 9.3): a
  programmer's error and a signal aborted already first, each refused and never counted, where the
  TypeScript client checked a notification bound to the call after its credential, and both sides
  checked a command's after its connection; then the call starts; then every refusal with a code,
  `SESSION_REQUIRED` and `DESTINATION_UNREACHABLE` before it goes among them, and a command to a
  connection not open, which fails `DisconnectError`, `DisconnectException`, as one whose
  connection closes does.
- The spec's preamble: each file of entries is named by a section whose clauses it plays, a group of
  vectors by its name, and each entry cites the units it checks; a side conforms to the wire by
  sections 1 to 15, to what it declares by section 16, and to what its codecs write and read by
  section 17, for each encoding it offers, a relay offering none; it does what each entry says, but
  an entry whose `differs` names a row of the support matrix and its language, and a unit no entry
  cites binds it all the same. Sections 6.1 and 9.5 point to section 17.
- Spec 9.2: step 3 answers `DESTINATION_UNKNOWN` to a request that names a destination at a receiver
  that relays nothing, and a receiver that relays takes section 14.3's steps in place of steps 3 to
  7, and goes on as section 14.2 says in place of step 8, as both sides do; a conversation plays a
  relay that verifies presented an `ELSEWHERE`.
- Spec 11.6: the result of a request that opens a subscription, too large for one envelope, is
  answered `PROCEDURE_FAILED` and reported `PAYLOAD_TOO_LARGE`, as 12.1 has it and both sides do;
  a conversation plays it.
- Spec 9.1, 9.7, 11.10, 12.1, 12.2 and 15.5 say what both sides do where their words fell short: a
  requester with no call id free, a failure that ends a subscription at the client that holds it,
  the application that sets a queue's bounds, a result's header counted with an announcement, the
  bytes a receiver reserves for its transfers, how long a cancelled call id stays reserved.
- A router refuses a declaration as it is made — a resolver registered, a requester made, a
  notification registered — out of its range or off its form (spec 16.10), on both sides, before
  any reason of its own and its registry's: a `ProgrammerError` and an `ArgumentException`, where a
  requester's and a notification's checked nothing, and a resolver's revision and name were
  anything. A service manager's `getNotification`, `GetNotification`, checks before its own reason.
- The C# side writes a JSON payload in RFC 8785's canonical form, where it wrote
  `JsonSerializer`'s: a character outside ASCII as it is, and `+`, `<` and `>` too, where it escaped
  them; a number as ECMAScript writes its double, `1e+21` and `0` where it wrote `1E+21` and `-0`;
  members sorted. It reads a number with `double.Parse`, a tie to the even, where `JsonElement`
  reads some ties of 768 digits to the odd neighbour, and refuses bytes that are not UTF-8.
- The TypeScript side reads a JSON payload as I-JSON: bytes that are not UTF-8, a byte order mark, a
  name given twice, a surrogate alone, a number past the largest double and a payload nested deeper
  than 64 are answered `PAYLOAD_UNDECODABLE`, where it read them; it writes members sorted, and
  refuses what JSON has no value for — `undefined`, `NaN`, a `Date`, a `Map`, a `BigInt`, a function,
  an object of a class, an array with a hole — where `JSON.stringify` converted it.
- A JSON payload's value is its canonical form's on both sides: `1.0` is `1`, `-0` is `0`, and an
  integer past 2⁵³ − 1 is the double nearest it.
- A value that does not write, on both sides (`spec/debugging.md` 4.3 and 10.1): a request's fails
  its call before anything goes, written before its trace and its deprecation, so nothing is traced,
  deprecated or counted; a notification's goes to none of its subscriptions, counted `failed` for
  each and reported once by its router, and notifying fails no caller. A router's notify takes the
  reason in its payload's place: the TypeScript side's `IRouterLike.notify` takes
  `Uint8Array | Error`, and the C# side's `IRouterLike.Notify` has an overload of an `Exception`.

- A notify filter takes one argument, the subscriber: `ISubscriber`, its `connectionHandle` and
  its session's `identifier`, and `Subscriber`, a record of `init` properties, which replaces the
  C# side's internal `SubscriptionPlace` (decision 0018). On the TypeScript side `ISubscriber` moves
  to the shared types, generic over its handle, `string` by default, and the `service-manager`
  entry exports it with `ProcedureKind`, `IBoundCall`, `IRegistrar` and `SessionIdentifier`.
- A notification asked for again at another window, or with none against one, is refused on both
  sides, a `ProgrammerError` and an `InvalidOperationException`, where the second window was dropped
  in silence.
- A call bound to its payload is a bound call: the C# delegate `Requester<TResponse>` is
  `BoundCall<TResponse>`, and on the TypeScript side `IRequest` gives an `IBoundCall` and
  `INotification` an `IRegistrar`, each with a `then` no promise matches, so awaiting one with its
  options' call forgotten does not compile.
- The C# side's `NotifyRequest` is a record of `init` properties, `Procedure`, `Filter` and `Key`,
  and `IRouterLike.Notify` has two overloads, of a payload and of the `Exception` a value that did
  not write gives, where `NotifyRequest` was positional: one shape on both sides, the TypeScript
  union's two arms.
- The C# interop service's `Offer` takes any `IBeadServer<string>`.
- Spec 12.5 and 12.6.1: the last chunk of a transfer is full at most, and both sides refuse one past
  full `CHUNK_INVALID`. A sender whose `chunkBytes` is larger than its receiver's, whose chunks
  0.1.0 placed, is refused so: both ends set `chunkBytes` alike (12.2). 12.2 says a receiver holds
  `chunkBytes` to a CHUNK, and an opening and a payload sent whole to `maximumEnvelopeBytes`; 12.3.3
  states the order of its refusals, `PAYLOAD_TOO_LARGE`, `CAPACITY_EXCEEDED`, `CHUNK_INVALID`. Three
  conversations play them.
- A WebSocket server takes an upgrade from its own origin, or with no `Origin`, by default: any
  client that sends an `Origin` is judged by it, as an HTTP exchange is, so a page of another origin,
  a development server on another port or an extension's among them, and a client that always sends
  one, Go's `x/net/websocket` among them, are refused 403 where they were taken. A client gets in by
  sending no `Origin`, by sending the server's own, or by being named in `origins`, `Origins`. A
  `file:` page, a `data:` page and a sandboxed frame send `null`, as a browser does in place of an
  origin it withholds, after a cross-origin redirect or under a referrer policy: naming `null` takes
  every one of them, of any site.
- A server's own origin is `http://` or `https://` followed by its request's `Host`, compared ASCII
  case-insensitively, the `Origin` field read as the serialized origin it carries, never parsed as a
  URL (spec 15.12, RFC 6454 §6.2), on both sides and both transports: an `Origin` of `ws:`, `wss:`,
  `ftp:`, `file:` or any other scheme, or with a path or a userinfo, naming the server's host, is
  refused 403 where the HTTP server took it. Every browser writes its `Origin` and its `Host` from
  one URL, and keeps its own.
- Both sides' WebSocket servers answer 426 an upgrade of any `Sec-WebSocket-Version` but 13, or of
  none, naming 13 in their own `Sec-WebSocket-Version`, and close its connection (spec 15.2, RFC 6455
  §4.2.2): the TypeScript side's where `ws` took version 8, whose handshake carries its origin in
  `Sec-WebSocket-Origin`, and answered any other 400; the C# side's where it answered 426 alone. An
  upgrade is judged by the `Origin` an exchange is.
- A WebSocket server judges a request at its address in the order spec 15.2 states: 400 as HTTP
  answers it to a `Host` missing, repeated or no host; 403, `host-refused`, to a host not taken,
  whatever the request; 405, `method-refused`, to a method but `GET` or `HEAD`, its `Allow` naming
  both; 426, `upgrade-required`, to a request that asks no WebSocket, a `HEAD` and an `HTTP/1.0`
  request among them; 426, `version-refused`, to a version but 13, or a version listed; 400,
  `malformed`, to a malformed upgrade, a key with a space inside, two version fields, a malformed
  `Sec-WebSocket-Protocol` and content among them; each 426 naming `websocket` in its `Upgrade`
  (RFC 9110 §15.5.22), each refusal marked, never stored nor sniffed, its body empty, its connection
  closed. An `Upgrade` listing `websocket` among other protocols is taken. The TypeScript side
  answered such requests 400 or 405 unmarked, or 426 with `ws`'s own body; the C# side answered them
  426 alone, and took a key with a space inside, a version listed in one field, two version fields
  and a malformed `Sec-WebSocket-Protocol`.
- An HTTP server answers 400 an HTTP/1.1 request without a `Host`, and one with two `Host` field
  lines or a `Host` that is no host (spec 15.12, RFC 9112 §3.2), unmarked, on both transports.
- The TypeScript side asks Node 24.9 or later, whose `shouldUpgradeCallback` its WebSocket server
  judges a request through before `ws` reads it.
- The TypeScript side's WebSocket transports take a message of an envelope's limit by default,
  16,778,240 bytes, `MAXIMUM_MESSAGE_BYTES`, as the C# side's do: the server where `ws` took
  104,857,600, the client wherever its `WebSocket` takes a bound, `ws`'s; `createWSClient` holds it
  to its limits, as `createWSServer` does.
- The TypeScript side's `IIncomingMessageLike`, the request a `WebSocketServer` hands its transport,
  gives its headers, its raw headers, its HTTP version and its method, and its socket's address, as
  Node's request does; the socket the transport answers raw, a `CONNECT`'s or an upgrade `ws` cannot
  read, is an `IUpgradeSocketLike`, `end`, `destroy`, `on` and `once`. `IHTTPRequestLike` gives its
  `httpVersion`. The WebSocket transport builds its own `node:http` server and hands it to its
  `WebSocketServer` as `server`, beside `maxPayload`, what `IWebSocketServerConstructor` takes:
  Node's `shouldUpgradeCallback` hands `ws` only the upgrades the transport takes, and the transport
  answers every other request itself. It listens for `wsClientError` as a guard, answering 400
  `malformed`. A `WebSocketServer` given in place of `ws`'s takes its upgrades from that server, as
  `ws` does.

### Removed

- The debug statistics, for the metrics registry: `createDebugStatistics`, `IDebugStatistics`,
  `IDebugStatisticsOptions`, `IDurationSummary`, `DEBUG_STATISTICS_DEFAULTS` and
  `debug-statistics.ts` on the TypeScript side; `DebugStatistics`, `DebugStatisticsOptions` and
  `DurationSummary` on the C# side; and their seven twin tests a side.

### Fixed

- The HTTP transport, on both sides, answers 200, then cuts, the exchange of a request it handed on
  when handing it on closes the connection, where it answered 404 `connection-unknown`, a refusal
  that says nothing was tried.
- The C# side's trace counts a call's duration on its clock's monotonic reading, as the TypeScript
  side's does, where it read the wall clock, which a clock set by hand moves; the twin test plays on
  both sides.
- The C# side's trace of a received call starts as its resolver takes it, before its admission and
  its decoding, as the TypeScript side's does, where it started once the payload decoded; through a
  router, which asks the admission itself, both start once it admitted the call.
- A debug listener that throws, or a filter around it, no longer fails a call that got its result,
  nor leaves a request unanswered, its requester waiting out its timeout, against spec 9.5, on both
  sides: each listener is called within a guard, what it throws is reported, and the call keeps its
  outcome, its answer and what goes on the wire. The twin tests that pinned the opposite are
  reversed, and one more answers a request as a listener throws on its `rx` step.
- The C# side's server router fails a request of its own that names no connection, or that
  subscribes, by the task it gives, as the TypeScript side's does by its promise, where it threw as
  it was called.
- Both sides refuse `CHUNK_INVALID` a chunk before the last past full, which spec 12.6.1 refuses,
  where they placed it.
- Both sides cut a failure's detail back to the start of the character the cut fell in, and no
  further: a continuation byte at the cut that no character before it reaches drops nothing (spec
  7.3). Two vectors.
- A resolver registered on a router, on both sides, that fails before it answers is answered
  `PROCEDURE_FAILED`, as spec 9.5 says, where its requester waited out its timeout; the twin tests
  that pinned the silence are reversed.
- The TypeScript side's HTTP server takes its own origin with a `Host` in any ASCII case, as the C#
  side does, and both take a host among `hosts` in any ASCII case (RFC 9110 §4.2.3).
- A WebSocket server upgrades no `HTTP/1.0` request, whose `Upgrade` it ignores (RFC 9110 §7.8).
  The TypeScript WebSocket server refuses an upgrade with content, whose body it read as frames, and
  an upgrade without a `Host`, which it took; both TypeScript servers refuse a request with two
  `Host` field lines, which they took by the first, or with a `Host` that is no host.
- The C# side's servers read the `Host` field as it came, as the TypeScript side's do, where
  ASP.NET Core's `HttpRequest.Host` turned its punycode into Unicode: a page on an IDN host, its
  `Host` and its `Origin` in punycode as a browser sends them, is its own where the HTTP server
  refused it 403; `hosts` names such a host in punycode, the form the field carries; and a `Host` of
  invalid punycode, `xn--a` say, is a host as any other where the HTTP server answered 500.

### Security

- A WebSocket server takes an upgrade only from the hosts and origins it takes, `hosts`, `Hosts`,
  and `origins`, `Origins`, as the HTTP server does, and refuses any other 403, `host-refused` or
  `origin-refused`, its body empty: a page of another origin no longer calls a server on the
  loopback. It judges its own origin by `Host`, and refuses a host it does not take whatever the
  request, as the HTTP server does: `hosts` refuses a page that rebinds its name to the server's
  address.
- The C# side's `TransportMessage`, `SessionRequest` and `Session<TData>` write whether a
  credential or a session's token is there in their strings, never it.

## [0.1.0] - 2026-10-02

### Added

- The Bead specification, `spec/spec.md`, for layout `0xA1`: the prefix, kinds, flags and blocks,
  reading an envelope, failures and the protocol's codes, calls and answers, cancel and
  reservation, subscriptions and pacing, transfers, sessions, relays and transports.
- The conformance files both implementations play: `spec/vectors.json` (123 vectors in 9 groups),
  `spec/conversations.json` (72 conversations) and `spec/interop-service.json`, with the generators
  that write them, `spec/generators/make_vectors.py` and `spec/generators/make_conversations.py`.
- The TypeScript implementation, `@francisdesjardins/bead`, in `implementations/typescript`: the
  WebSocket, HTTP and Web Worker transports, each a client and a server; the client and server
  routers; the service, session and notification managers; the client and server facades; gauges
  and health; and its interop server.
- The C# implementation, in `implementations/dotnet`: `Bead.Core`, `Bead.Transport.WebSockets`
  and `Bead.Transport.Http`, at behavioural parity with the TypeScript side, with its interop
  service and server.
- Interop both ways, over WebSocket and HTTP: the C# client against the TypeScript server and the
  TypeScript client against the C# server, required in CI by `BEAD_INTEROP_REQUIRED=1`.
- The demo, `yarn demo`, and its static build for a playground, `yarn playground:build:file`.
- `docs/decisions/`: the decision records, 0001 to 0009, and their index.
- `docs/support.md`: the support matrix, each feature in each language with the test that holds it,
  and the differences between the implementations.
- `tools/check-commits.mjs`, which holds every commit subject to Conventional Commits.
- `tools/coverage-report.mjs`, a local command: it merges the TypeScript side's istanbul report and
  the C# side's cobertura reports, and prints what the tests leave unrun, file by file.
- CI, on a pinned runner image, `ubuntu-26.04`: `spec`, `typescript` on Node 26 and on the floor,
  24, `dotnet`, `commits`, and `ci-ok`, the one required check. `typescript` also builds the demo's
  static playground and holds the root's files to the formatter.
- `.githooks/`, opt-in with `git config core.hooksPath .githooks`: the Conventional Commits check
  over each message, and the checks a clone keeps for itself in `.claude/local/`, when it has them.
- `CLAUDE.md` and `.claude/workflows/`: the standing instructions for Claude sessions, and their
  workflows.
- The licence, Apache-2.0.

[Unreleased]: https://github.com/francisdesjardins/bead/compare/v0.22.1...develop
[0.22.1]: https://github.com/francisdesjardins/bead/compare/v0.22.0...v0.22.1
[0.22.0]: https://github.com/francisdesjardins/bead/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/francisdesjardins/bead/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/francisdesjardins/bead/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/francisdesjardins/bead/compare/v0.18.3...v0.19.0
[0.18.3]: https://github.com/francisdesjardins/bead/compare/v0.18.2...v0.18.3
[0.18.2]: https://github.com/francisdesjardins/bead/compare/v0.18.1...v0.18.2
[0.18.1]: https://github.com/francisdesjardins/bead/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/francisdesjardins/bead/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/francisdesjardins/bead/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/francisdesjardins/bead/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/francisdesjardins/bead/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/francisdesjardins/bead/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/francisdesjardins/bead/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/francisdesjardins/bead/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/francisdesjardins/bead/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/francisdesjardins/bead/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/francisdesjardins/bead/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/francisdesjardins/bead/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/francisdesjardins/bead/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/francisdesjardins/bead/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/francisdesjardins/bead/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/francisdesjardins/bead/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/francisdesjardins/bead/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/francisdesjardins/bead/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/francisdesjardins/bead/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/francisdesjardins/bead/releases/tag/v0.1.0
