# Decisions

Why Bead is shaped the way it is. One file per decision, each one readable on its own.

A record states a decision that holds: what forced it, what it is, and what it costs. The spec says
what an implementation does, and the code how; a record says why, so that a reason outlives the
person who held it. Code, configuration and other records cite a record by its number, and **a
number, once given, names its decision for good: it is never given to another**, as an RFC's or a
PEP's is not, since commits, tags and released CHANGELOG sections cite it where nothing can rewrite
them. Between two releases, records are regrouped, moved in the index, normalized and renamed where
that reads clearer, every citation moving with them; a record is never renumbered, and the index,
not the numbers, gives the order to read them in. A record merged into another keeps its file, a
short one whose Status says `merged into` its successor and links it, so that whoever comes by the
old number finds where its decision went; the release's CHANGELOG section names each merge. Gaps in
the numbering stay.

**A decision is changed, not appended to.** A record is rewritten in place while its decision holds,
so it reads as it stands: what changed, and when, is the CHANGELOG's and the commits'. A record that
only grows, a date at a time, makes its reader replay every step to learn where things stand. A part
that becomes a decision of its own takes the next number never given, and the record it leaves
names it in its Scope, where a reader who comes by the old number looks. A decision that reverses
keeps its number; its Status names what replaced it, and its successor is written beside it. A
file's name stays unless it misleads.

**At each release, the records are brought to it.** A record is in the present, with its view on
what is ahead: what it said was coming, and that the release carries, is stated as what holds; what
it said of how things were leaves it; what is still ahead stays ahead. The `bead-release-documents`
workflow does it, for the records as for every document that states where Bead goes, on the
release branch before the finish, and `tools/release.mjs prepare` lists it among what a release
owes by hand.

## Where Bead goes

Bead is typed two-way RPC with client-paced notifications, transfers under credit and sessions,
alike in a tab, a Web Worker, a server and over a topic-based publish/subscribe broker used as a
transport, never a network of its own
([0021](0021-a-broker-is-a-transport-and-bead-is-never-a-network.md)) — MQTT 5's
([0041](0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md))
and AMQP 1.0's on RabbitMQ 4
([0043](0043-over-amqp-1-0-a-participant-is-one-connection-whose-exclusive-inbox-ends-with-it-and-a-parcel-one-message-of-one-profile-each-counted-to-its-byte.md))
— and proven byte for byte by the conformance files and the interop.

Its third language, Rust, has its core: the envelope's codec, its routers and managers, the service
layer, its server half and its client half, its sessions and credentials, the trace, the filter and
the registry, the in-memory transport, the broker's core over an in-memory broker with the joined
transport, and its `proto` codec on Buffa, under a toolchain, lints denied whole and a CI job of its
own ([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)). Its
transports over WebSocket (RFC 6455) and HTTP/1.1 and HTTP/2 (RFC 9110, 9112, 9113) are features
of its core, with the interop both ways with the TypeScript and C# sides
([0049](0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md)).
Its MQTT 5 binding is a feature of its core and a client of its own over its sockets, with the
interop both ways over it
([0050](0050-the-rust-sides-broker-bindings-are-features-of-its-core-and-mqtt-5-a-client-of-its-own-over-its-sockets.md)).
beadc's Rust target writes each package's typed shells beside the messages Buffa writes, the lists
of the procedures a server's transports take and the validators of a blueprint's rules, their
runtime in `bead-protobuf`; `examples/hello` has its Rust half, and the Rust interop's descriptors
are generated
([0051](0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md)).
Its HTTP/JSON gateway is a feature of its core and its JSON mapping a feature of `bead-protobuf`,
met by one trait; an output with `gateway` writes the route table, the HTTP client and the
document, `examples/hello`'s Rust half serves a gateway, and the interop runs both ways over it
([0052](0052-the-rust-sides-gateway-is-a-feature-of-its-core-its-json-mapping-a-feature-of-its-proto-codec-and-a-head-never-holds-a-stream.md)).
It plays the conformance files it reaches, each part it lacks a row of the support matrix ahead
([0004](0004-one-behaviour-in-every-language.md)). Ahead, in this order:

- **the Rust side's AMQP 1.0 binding**, its client one of the three branches
  [0050](0050-the-rust-sides-broker-bindings-are-features-of-its-core-and-mqtt-5-a-client-of-its-own-over-its-sockets.md)
  weighs, under a record of its own
  ([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md));
- **a payload's rules written in CEL**, a total subset beadc compiles into each side beside the rules
  it compiles already, and then the rules
  [0035](0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md)
  refuses: the well-known string formats, `bytes.pattern`, `bytes.in`, `any`, `duration`,
  `timestamp`, `field_mask` and `predefined` rules; and protovalidate's Go runner as a gate beside
  the differential;
- **a connection's close code carried on `close`**, what its peer said — 1000, 1001 or a 4xxx — on
  every transport ([RFC 6455 §7.1.5](https://www.rfc-editor.org/rfc/rfc6455#section-7.1.5),
  [§7.4.1](https://www.rfc-editor.org/rfc/rfc6455#section-7.4.1)), `error` keeping what a side ends a
  connection for of its own ([0033](0033-a-side-bounds-what-a-peer-holds-of-it.md));
- **a relay that carries a subscription**, which a page across a broker needs
  ([0019](0019-a-relay-terminates-each-leg-and-routes-nothing-past-it.md)).

Ahead besides: each a record binds, as it names; each no record decides, by a decision of its own
that meets the Tenth Man:

- what [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md) keeps
  ahead of the Rust side's trace: an optional bridge from it to `tracing`;
- what [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md) keeps
  ahead of the Rust side's core: its service manager over a router of the application's own,
  through a port of the crate's own;
- what [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md) keeps
  ahead of a typed `proto` read's stack: Buffa's generated decoder, its view and its owned
  conversion, made iterative or small-framed, upstream; a message nested 100 deep played over a
  Bead transport by every side; an interop case that sends the interop server a deep message; a
  wasm32 build of the codec's read run 100 deep in an engine; a rule of spec 17.2 for a reader
  whose stack is too small for its message; the revision of spec 17.9 and
  [0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md) that a decoder
  of Bead's own needs, by a round of its own; and clippy's list closed to every way to start a
  thread;
- **the core in a page and in a worker**, the Rust side's and the C# side's in one stage, with its
  executor, its clock and its tests, then what it serves there: the transports in a page, the Rust
  side's client over the page's `WebSocket` and `fetch` among them
  ([0049](0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md)),
  the Web Worker transport, the DevTools hook from their clients, its contract then a document every
  side reads ([0015](0015-a-pages-client-announces-itself-to-a-devtools-hook.md)), and a Rust
  worker for the demo
  ([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md));
- **the transports' client part** of the conformance over HTTP and a WebSocket, as the broker's
  cases have one, with the outcomes the spec names for a client's call
  ([0004](0004-one-behaviour-in-every-language.md)) and the defaults of a client's durations
  ([0014](0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md));
- **a step over HTTP/2 in the conformance files**, by a round of its own, where each side's own
  test holds its answer to a request HTTP/2 refuses
  ([0004](0004-one-behaviour-in-every-language.md),
  [0026](0026-a-server-tells-each-refusal-it-judges-and-a-client-names-the-one-it-reads.md));
- what [0004](0004-one-behaviour-in-every-language.md) keeps ahead of the header refusals'
  details: one byte after each chunk's header, a record after each failure's, and the vectors of
  the kept bit 0x01 on a request, a result and a failure failing their flag alone, so that each
  vector fails one check alone; a failure's record and a header of two forbidden flags, whose
  detail names both as one value; the case of a detail's hexadecimal decided, then the remaining
  header and prefix refusals pinned, and `detail` required in `headerRefusals`;
- what [0004](0004-one-behaviour-in-every-language.md) keeps ahead of the durations' conformance:
  `1.4999999 ms` among the inputs of `spec/durations.json`, with the Rust side's harness rounding it
  once, as its interop server does, or a `differs` row that names the Rust side;
- what [0004](0004-one-behaviour-in-every-language.md) keeps ahead of the interop service's
  `register`: what it does with an audience that is no string, and with no destination, where the
  sides part, decided by a round of its own and played by a conversation;
- **a relay across languages in the interop**, one side's relay in front of the other's
  destination, in the twin tests' place for a relay's two legs' limits and the session its
  requesters share ([0004](0004-one-behaviour-in-every-language.md),
  [0019](0019-a-relay-terminates-each-leg-and-routes-nothing-past-it.md));
- **the DevTools extension on Firefox**, its own glue beside the core every browser shares, and an
  adapter's own gauges in its Broker view, MQTT 5's Receive Maximum and its PUBACKs to settle among
  them ([0015](0015-a-pages-client-announces-itself-to-a-devtools-hook.md));
- **a counted call's cost, measured**: a call counted against one not counted, on each side, a
  measure beside those the benches take
  ([0013](0013-every-language-debugs-alike-at-no-cost-when-off.md));
- the form of a parcel event's `kind` for every byte spec 15.17 names no kind for, the advisory
  kinds included, in one notation, by a round of its own
  ([0013](0013-every-language-debugs-alike-at-no-cost-when-off.md),
  [0026](0026-a-server-tells-each-refusal-it-judges-and-a-client-names-the-one-it-reads.md));
- **the Rust bench's loopback layers**, beside its in-memory one, as the TypeScript and C# benches
  measure theirs
  ([0049](0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md));
- **a constrained C side**, which builds debugging by its switches
  ([0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)), refuses a declaration out of
  its range alone ([0017](0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md))
  and polls deadlines on a 1 kHz loop
  ([0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md));
- **a connection's age and a graceful drain**, for every long-lived transport at once, a
  WebSocket's and a broker's, as HTTP/2's `GOAWAY` drains one
  ([RFC 9113 §6.8](https://www.rfc-editor.org/rfc/rfc9113#section-6.8)) and gRPC's
  `MAX_CONNECTION_AGE` re-spreads them
  ([0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md));
- what [0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md)
  keeps ahead of an OPEN: a client's first parcel that carries what its OPEN claimed, so that its
  acceptor holds nothing before it
  ([RFC 4987 §3.6](https://www.rfc-editor.org/rfc/rfc4987#section-3.6));
- what
  [0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md)
  keeps ahead of a broker: an acceptor that proves itself to its opener; a publisher's identity a
  broker vouches for standing for an `ELSEWHERE`, RabbitMQ's validated `user-id` its way over
  AMQP 1.0
  ([0043](0043-over-amqp-1-0-a-participant-is-one-connection-whose-exclusive-inbox-ends-with-it-and-a-parcel-one-message-of-one-profile-each-counted-to-its-byte.md));
  and a word that says a client transport's leg is secured elsewhere, for every client transport at
  once;
- what [0033](0033-a-side-bounds-what-a-peer-holds-of-it.md) keeps ahead of the bounds a side keeps
  against a peer that holds it: a bound on the resolvers that outlive a closed connection, which
  neither Go, Kestrel nor a standard bounds, kept by the key 15.12 bounds connections by, an address
  or a participant's id, in the round of 0030's fit; a relay's fairness among the requesters that
  share a leg B, so the resolvers one requester's cancels leave at a destination refuse no other; a
  close on a rate of refusals past the first count, as Kestrel's; a bound on the payload bytes of
  the calls a connection has answered, as HTTP/2's connection window; a raise of
  `maximumAnsweringCalls` for one trusted connection; a requester's queue past it; a budget of what
  waits for every socket together, as `bodyBytesBudget` is for bodies; the connection of a `POST`'s
  answer lost another way, as its client goes or with its session, closed as spec 15.7 asks, on
  every side; the end of an HTTP/2 answer told on the TypeScript side to a client that keeps a
  window full, as the C# and Rust sides tell it; on the Rust side over HTTP/2, a stop that finds
  nothing under way waiting at its pace for an answer the socket still holds, the answer to a
  request that crosses a GOAWAY kept, and a `send` settling as its answer's pace does; and a probe
  of a timer of the C# transport's own that watches a head's first byte, to learn whether it closes
  an idle HTTP/1.1 socket within 15.12's 2 seconds;
- what
  [0056](0056-a-websocket-server-holds-a-message-partway-to-a-budget-and-a-rate-and-every-side-reads-its-frames-at-their-heads.md)
  keeps ahead: the HTTP transport's `bodyBytesBudget` and a broker's `heldBytesBudget`, which refuse
  the newcomer, brought to its cast-off, the most first; a frame cut at a byte of its head in
  `spec/transports.json`, by a change of its schema; and a table of transcoding 3.9 played through
  a gateway each player builds, beadc's among them;
- what [0001](0001-the-envelope-sits-at-fixed-offsets.md) keeps ahead of a transfer: a share of the
  budget per connection or per address, with
  [0033](0033-a-side-bounds-what-a-peer-holds-of-it.md)'s byte bound per connection;
- **one corpus read alike by every side's parsers**, held as a gate, as
  `tools/protobuf-conformance.mjs differential` holds a `proto` payload
  ([0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md)):
  the parsers the sides fuzz, the ten every side shares
  ([Fuzzing](../maintaining.md#fuzzing)), each read on one corpus by every side and compared,
  beside the seeded mutations of the envelope and the parcel that each side's suite reads alike and
  judges alone; and the `envelope` target's writer held to the refusals it documents, as
  `broker-parcel`'s is ([0006](0006-a-rule-has-its-gate.md));
- what [0030](0030-a-server-believes-x-forwarded-for-from-the-proxies-it-names-and-counts.md)
  names: `Forwarded`, an IPv6 client keyed by its prefix, and a per-address value fit for a NAT,
  for an HTTP server and a WebSocket server at once; and a gauge of a gateway's bounds per address;
- a hook that verifies a WebSocket's credential at its upgrade, refusing before the 101, and the
  credential a WebSocket's upgrade carried replaced in place on its live connection
  ([0032](0032-a-websocket-upgrade-from-no-page-carries-its-credential-beside-every-envelope.md));
- **an opt-in that hands a procedure its call's bearer credential**, a `JWT`'s token or what its
  transport carried beside an `ELSEWHERE`, both schemes at once, to the procedure that asks alone,
  as RFC 8693's token exchange or a call on its user's behalf needs
  ([0010](0010-a-request-presents-a-credential-of-a-scheme.md));
- an ES256 key's point among the shape section 13.8 holds a key to, so that a key whose `x` and `y`
  name no point of P-256 is refused as it is given, alike on every side and held by the conformance
  files ([0010](0010-a-request-presents-a-credential-of-a-scheme.md));
- a bound that tells an event iterator's loop of a lag and lets it go on, as tokio's `broadcast`
  tells `Lagged`, for the TypeScript and C# sides at once with an iterator on the C# side, the Rust
  side's events being callbacks
  ([0023](0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md));
- what [0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)
  keeps ahead of a service manager typed by its side: on the TypeScript and C# sides, a wrapper per
  side that proves its router's side, refused at construction over a router of the other side, by a
  round of its own;
- what [0047](0047-every-side-shows-one-public-surface.md) keeps ahead of the public surface: the
  C# side's twins of the declared defaults the TypeScript and Rust sides export, and the twins of
  the TypeScript defaults that `tools/names.tsv` marks `alone`, additions that break nothing; and
  a pass over every member, each member's name held to a row of `tools/names.tsv` as each public
  name is, with a list of exceptions;
- what
  [0057](0057-a-wire-formats-numbers-are-named-after-their-standard-one-name-on-every-side.md)
  keeps ahead: merging the duplicated base64 codecs;
- **the options of `bead/options.proto` frozen at their v1**, after an adversarial review: a
  failure's deprecation message, an extension on `EnumValueOptions`; an application failure's own
  status, an option of its enum value's; and one public copy of the options' C#
  ([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md),
  [0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md));
- what
  [0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)
  keeps ahead of HTTP/JSON transcoding: a gateway apart from its server, over a real transport,
  which a pool of connections would spare a handshake an exchange; a `raw` body streamed as a
  transfer as it comes; OpenAPI 3.2.0, whose `itemSchema` describes a stream's events; and
  `google.api.field_behavior` read into `readOnly`, `writeOnly` and `required`;
- what
  [0052](0052-the-rust-sides-gateway-is-a-feature-of-its-core-its-json-mapping-a-feature-of-its-proto-codec-and-a-head-never-holds-a-stream.md)
  keeps ahead of a gateway: mounting Bead and its gateway in a host, a framework among them, a round
  of its own; a `Service` that reads its caller's address from an extension of Bead's, beside the
  Rust side's `answer`; and the Rust caller's typed write in place;
- what [0053](0053-a-client-presents-the-tls-certificate-and-trusts-the-authorities-its-application-names-in-one-shape-on-every-side.md)
  keeps ahead of a client's TLS: a server that takes its peer's certificate as an identity at its
  admission, the C# HTTP server's client-certificate mode, RFC 9440's fields over a WebSocket and
  over a believed proxy, and RFC 8705 §3's binding between a `JWT` and the certificate; a platform's
  TLS object for the brokers, on every side at once; the interop over TLS, each side's client
  presenting `spec/pki`'s certificate to the others' servers through a TLS front; and a gateway
  caller's `tls`, on every side at once;
- what
  [0054](0054-a-client-connects-the-loopbacks-names-to-the-loopback-itself-through-no-resolver-and-no-proxy.md)
  keeps ahead of a client's connect: one behaviour on every side for the platform's proxy, for a
  host off the machine, by a decision of its own; and a dialer of the TypeScript side's own over
  `node:http` and `node:https`, so that its HTTP client and caller connect the loopback themselves
  without undici, by a round of its own;
- what
  [0049](0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md)
  keeps ahead of a connect: a host's IDNA reading alike on every side, and a host's
  final dot left out of the TLS server name of the TypeScript HTTP client and caller in Node;
- what
  [0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)
  keeps ahead of a gateway's problems, each a round of its own: a report's context, the exchange and
  the route it came of; an event for each refusal of the gateway's own; and an occurrence's id in a
  problem, [RFC 9457 §3.1.5](https://www.rfc-editor.org/rfc/rfc9457#section-3.1.5)'s `instance`;
- what
  [0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)
  keeps ahead of `beadc init` and the wiring: several services in one folder; a local workspace of
  several services; a contract fetched by the wrappers from a git commit, and a contract as a
  package; a service in a page; removing a choice by init; Rust's init over AMQP 1.0, which Rust's
  AMQP 1.0 binding brings; the joined server
  placing whole envelopes on a connection whose transport carries no transfer, so that an HTTP
  client and a WebSocket client at their defaults both reach one wiring past 1 MiB; a C#
  project's restore that downloads Bead's packages, so that git holds the lock alone; and, each by a
  round of its own, the transports' bounds derived from the server's limits in the runtime, the
  joined server's one timeout and one set of limits, and the gateway's limits defaulting from the
  server's;
- what
  [0060](0060-a-failures-detail-goes-into-its-errors-message-escaped-as-a-json-string-holds-it.md)
  keeps ahead of a peer's text: the rest of it in an error's message, escaped on every side by a
  round of its own, 7.7 widened to it (the gateway's report of a refused scheme, a WebSocket's close
  reason, the `bead-refusal` mark, a broker's REFUSE reason, the Rust side's
  `CallError::Disconnected`, the interop servers' lines); and a failure printed whole, brought to
  7.7's rule;
- **publication**: the packages on npm, NuGet and crates.io, and the options' number of protobuf's
  global registry ([0008](0008-three-version-axes-and-names-qualified-by-their-owner.md),
  [0055](0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md));
  and what
  [0061](0061-the-libraries-are-attached-to-each-github-release-summed-and-attested-and-rust-is-taken-by-its-tag.md)
  keeps ahead of each release's libraries: packed reproducibly by one tool, and packed again from a
  fresh clone of the tag to be compared byte for byte; attached once, from a draft that holds every
  file, checked, then published by its id; immutable releases, checked by the run once it
  publishes; the dispatch on the tag alone; the attestation's one bundle attached; Installing Bead's
  check in POSIX shell and PowerShell 7, by the tag's commit held on `main`, every sum, GitHub's CLI
  and cosign; its C# part judged by what restore took, and a Rust block that checks the
  commit `Cargo.lock` holds; its blocks run before publishing, and by `guides.yml` on
  every push that changes them, beside Getting started's library block; `BEADC-TODO.md` giving
  that check whole; and beadc's image's signature weighed against its attestation, in a round of
  0055's own.

### Work listed in the records

- [0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md#ahead)
  - A Rust `ServiceRouter` over a trait so an application can supply its own router.
  - A C# service manager that releases the types of copies it no longer holds, and their assemblies.
  - Two client sides of one Rust descriptor that read a notification once, whatever codec it holds.
- [0041](0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md#ahead)
  - An Authentication Method for MQTT 5 enhanced authentication (§4.12).
  - EMQX played beside Mosquitto in a weekly job.
  - Mosquitto played over TLS, including with a client certificate.
  - MQTT 5 DISCONNECT with 0x95, 0x81 or 0x82 on a packet past the participant's Maximum Packet Size,
    an unreadable packet or a packet before CONNACK. The broker keeps the participant's will.
  - Retransmission of an OPEN its MQTT broker loses.
  - MQTT servers that `beadc init` writes serving each name in a group.
  - The C# MQTT test subscribing to each name the TypeScript and Rust tests subscribe to.
- [0045](0045-a-router-takes-what-its-application-makes-in-one-queue-behind-the-turn-that-tells-it.md#ahead)
  - C# session events told by the router's one owner, with no listener that stops every connection.
  - A bound on session events a C# application raises while another thread tells them.
- [0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md#ahead)
  - A whole message output that includes extensions declared in files nothing imports.
  - A selection that reaches `Any` through the fields of the procedures it reaches.
- [0065](0065-an-application-shows-a-process-to-devtools-on-a-bead-server-it-starts.md#ahead)
  - A record's payloads, taken when the application asks for them, as text in each side's own words.
  - A participant's levels over a point, by a procedure of the debugging service.
  - The panel's word on a server that stopped answering, while its `pull` still waits.

A part that lands leaves this list and its record's Ahead section, and brings its gates to
[0006](0006-a-rule-has-its-gate.md)'s
table.

## The decisions

### The envelope and its calls

| #                                                                                                    | Decision                                                                                                        | Status   |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------- |
| [0001](0001-the-envelope-sits-at-fixed-offsets.md)                                                   | The envelope sits at fixed big-endian offsets, behind an 8-byte prefix and its layout byte                      | accepted |
| [0002](0002-a-subscription-goes-at-its-clients-pace.md)                                              | A client may pace its subscription, and what waits, waits by key                                                | accepted |
| [0010](0010-a-request-presents-a-credential-of-a-scheme.md)                                          | A request presents a credential of a scheme, in the header's last block, and runs in the session it resolves to | accepted |
| [0045](0045-a-router-takes-what-its-application-makes-in-one-queue-behind-the-turn-that-tells-it.md) | A router takes what its application makes in one queue, behind the turn that tells it                           | accepted |
| [0060](0060-a-failures-detail-goes-into-its-errors-message-escaped-as-a-json-string-holds-it.md)     | A failure's detail goes into its error's message escaped, as a JSON string holds it                             | accepted |

### Payloads

| #                                                                                                                                           | Decision                                                                                                                                | Status   |
| ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| [0016](0016-a-json-payload-has-one-form-whichever-side-writes-it.md)                                                                        | A JSON payload is read as I-JSON, its noncharacters aside, and written in RFC 8785's canonical form, the same bytes from every language | accepted |
| [0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md)                                         | A `proto` payload's records are read against its message before its library reads them                                                  | accepted |
| [0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md)                                                            | A `proto` payload is protobuf's binary format, read and written through each side's stock library, and Bead states only what is its own | accepted |
| [0035](0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md)                                              | A payload that reads is held to its message's rules before its resolver sees it                                                         | accepted |
| [0042](0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md) | A `proto` message that leaves a required field unset neither reads nor writes, and a gateway refuses it where its server would          | accepted |

### Services and their names

| #                                                                                                                                             | Decision                                                                                                                                                | Status   |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| [0017](0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md)                                                                   | Ids are for life, a procedure's name takes one ASCII form, and every side refuses a declaration off them as it is made                                  | accepted |
| [0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)                                               | A service's procedures are typed descriptors, served and called through one layer in each runtime                                                       | accepted |
| [0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)                                                  | A `.proto` becomes one checked blueprint, and each language's server and client are generated from it alone                                             | accepted |
| [0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)                                    | A procedure is also an HTTP route, which a gateway answers as one more client of its server, one connection an exchange                                 | accepted |
| [0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)                                  | One contract gives several packages, and a server's transport takes the procedures it is given                                                          | accepted |
| [0051](0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md)                                                 | beadc writes Rust each package's typed shells beside the messages Buffa writes                                                                          | accepted |
| [0052](0052-the-rust-sides-gateway-is-a-feature-of-its-core-its-json-mapping-a-feature-of-its-proto-codec-and-a-head-never-holds-a-stream.md) | The Rust side's gateway is a feature of its core and its JSON mapping a feature of its proto codec, met by one trait, and a `HEAD` never holds a stream | accepted |
| [0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)                                       | beadc init writes a contract or one service that runs, and generate writes the wiring its choices give                                                  | accepted |

### Transports and relays

| #                                                                                                                                 | Decision                                                                                                                                                           | Status   |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| [0012](0012-a-listen-held-is-not-silence.md)                                                                                      | A listen held is not silence, and a connection without a session is its server's                                                                                   | accepted |
| [0019](0019-a-relay-terminates-each-leg-and-routes-nothing-past-it.md)                                                            | A relay terminates each leg between two transports, and routes nothing past it                                                                                     | accepted |
| [0020](0020-http-draws-a-connection-by-a-token-and-a-listen-holds-it.md)                                                          | HTTP draws a connection by a token, and a listen holds it                                                                                                          | accepted |
| [0023](0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md)                                 | A transport goes on through its listener's throw, and takes nothing new once its stop began                                                                        | accepted |
| [0025](0025-a-transport-draws-each-connections-handle-and-gives-none-twice.md)                                                    | A transport draws each connection's handle, and gives none twice                                                                                                   | accepted |
| [0029](0029-a-listen-names-its-cursor-and-its-wait-in-fields-of-its-own.md)                                                       | A listen names its cursor and its wait in fields of its own, at the connection's one URL                                                                           | accepted |
| [0032](0032-a-websocket-upgrade-from-no-page-carries-its-credential-beside-every-envelope.md)                                     | A WebSocket upgrade from no page carries its credential beside every envelope of its connection, a client follows no redirect, and a connect bounds what it awaits | accepted |
| [0036](0036-an-in-memory-transport-connects-two-routers-of-one-process.md)                                                        | An in-memory transport connects two routers of one process                                                                                                         | accepted |
| [0062](0062-a-server-takes-several-transports-through-one.md)                                                                     | A server takes several transports through one, and a list's refusals are judged rule by rule                                                                       | accepted |
| [0046](0046-a-router-paces-each-connections-reads-by-what-it-has-not-taken.md)                                                    | A router paces each connection's reads by what it has not taken                                                                                                    | accepted |
| [0049](0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md)                 | The Rust side's sockets are features of its core, HTTP on hyper and a WebSocket's head read by Bead, and a target is read as a page's browser writes it            | accepted |
| [0053](0053-a-client-presents-the-tls-certificate-and-trusts-the-authorities-its-application-names-in-one-shape-on-every-side.md) | A client presents the TLS certificate and trusts the authorities its application names, in one shape on every side                                                 | accepted |
| [0054](0054-a-client-connects-the-loopbacks-names-to-the-loopback-itself-through-no-resolver-and-no-proxy.md)                     | A client connects the loopback's names to the loopback itself, through no resolver and no proxy                                                                    | accepted |
| [0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md)                                         | A client's dispose lets its router finish, then ends its transport for good                                                                                        | accepted |
| [0063](0063-a-transport-client-behaves-alike-whatever-its-transport.md)                                                           | A transport client behaves alike, whatever its transport: its reconnection, the end its connect fails by, a clock that refuses it a timer, and what its send takes | accepted |
| [0064](0064-a-client-authenticates-its-connection-by-the-protocols-own-procedure.md)                                              | A client authenticates its connection by the protocol's own procedure                                                                                              | accepted |

### Over a broker

| #                                                                                                                                                                 | Decision                                                                                                                                             | Status   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| [0021](0021-a-broker-is-a-transport-and-bead-is-never-a-network.md)                                                                                               | A topic-based publish/subscribe broker is one more transport, and Bead is never a network of its own                                                 | accepted |
| [0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md)                                                                      | Over a broker, a connection is placed once at its open, and named by both its ends                                                                   | accepted |
| [0039](0039-a-brokers-transport-numbers-its-parcels-and-sends-an-envelope-in-parts-under-its-peers-bound.md)                                                      | A broker's transport numbers its parcels, and sends an envelope in parts under its peer's bound                                                      | accepted |
| [0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md)                                                   | A broker's adapter offers bytes at topics, and Bead keeps its own credit, credential and heartbeat                                                   | accepted |
| [0041](0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md)                                                     | Over MQTT 5, a participant is one clean link and a parcel one PUBLISH, each counted to its byte                                                      | accepted |
| [0043](0043-over-amqp-1-0-a-participant-is-one-connection-whose-exclusive-inbox-ends-with-it-and-a-parcel-one-message-of-one-profile-each-counted-to-its-byte.md) | Over AMQP 1.0, a participant is one connection whose exclusive inbox ends with it, and a parcel one message of one profile, each counted to its byte | accepted |
| [0050](0050-the-rust-sides-broker-bindings-are-features-of-its-core-and-mqtt-5-a-client-of-its-own-over-its-sockets.md)                                           | The Rust side's broker bindings are features of its core, MQTT 5 a client of its own over its sockets                                                | accepted |

### A server's edge

| #                                                                                                                                | Decision                                                                                                                                                                               | Status   |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| [0024](0024-a-server-takes-the-loopbacks-names-ip-literals-and-the-hosts-it-is-told.md)                                          | A server listens on the loopback, takes the loopback's names, IP literals and the hosts it is told, each named by a request's authority                                                | accepted |
| [0026](0026-a-server-tells-each-refusal-it-judges-and-a-client-names-the-one-it-reads.md)                                        | A server tells each refusal it judges of its own, a client names the one it reads, and a request's field is visible ASCII where a side reads it                                        | accepted |
| [0027](0027-an-http-server-answers-cors-to-the-origins-it-names-and-to-no-other.md)                                              | An HTTP server answers CORS to the origins it names, and to no other                                                                                                                   | accepted |
| [0030](0030-a-server-believes-x-forwarded-for-from-the-proxies-it-names-and-counts.md)                                           | A server believes `X-Forwarded-For` from the proxies it names and as many unnamed ones as it counts                                                                                    | accepted |
| [0033](0033-a-side-bounds-what-a-peer-holds-of-it.md)                                                                            | A side bounds what a peer holds of it: the calls it answers on a connection, a request's bytes, a WebSocket server's connections, what waits for a socket, and a request that trickles | accepted |
| [0034](0034-a-server-tells-each-access-it-refuses-never-the-credential.md)                                                       | A server tells each access it refuses, never the credential                                                                                                                            | accepted |
| [0056](0056-a-websocket-server-holds-a-message-partway-to-a-budget-and-a-rate-and-every-side-reads-its-frames-at-their-heads.md) | A WebSocket server holds a message partway to a budget and a rate, and every side reads its frames at their heads                                                                      | accepted |

### Time

| #                                                                      | Decision                                                                                                                                     | Status   |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| [0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)     | Every side takes its time from a clock it is given                                                                                           | accepted |
| [0014](0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md) | A side holds a duration an application gives it as whole milliseconds from 1 to 2³¹ − 1, and every place that takes one is a row of one file | accepted |

### Beside the wire

| #                                                                                     | Decision                                                                                                                               | Status   |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| [0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)                       | Every language traces, filters and counts its calls, and traces its participants' parcels, alike, beside the wire, at no cost when off | accepted |
| [0015](0015-a-pages-client-announces-itself-to-a-devtools-hook.md)                    | A page's client and its broker participant each announce themselves to a DevTools hook, which watches them only while a panel is open  | accepted |
| [0065](0065-an-application-shows-a-process-to-devtools-on-a-bead-server-it-starts.md) | An application shows a process to DevTools on a Bead server it starts, which a panel pulls                                             | accepted |

### One behaviour in every language

| #                                                                                            | Decision                                                                                                                                                                                                | Status   |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| [0003](0003-one-word-one-meaning.md)                                                         | One word means one thing, and there are no abbreviations                                                                                                                                                | accepted |
| [0004](0004-one-behaviour-in-every-language.md)                                              | Every language plays one behaviour, held by the conformance files and the interop                                                                                                                       | accepted |
| [0047](0047-every-side-shows-one-public-surface.md)                                          | Every side shows one public surface: one name a concept, two parameters then one options object, no tuple, the same exports, each pinned to its list                                                    | accepted |
| [0057](0057-a-wire-formats-numbers-are-named-after-their-standard-one-name-on-every-side.md) | A wire format's numbers are named after their standard, one name on every side                                                                                                                          | accepted |
| [0005](0005-a-toolchain-per-language.md)                                                     | Each language keeps its own toolchain, and the root holds only what all share                                                                                                                           | accepted |
| [0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md)                           | The C# side composes interfaces, writes every body as a block, takes two parameters and an options record, and builds without a warning                                                                 | accepted |
| [0008](0008-three-version-axes-and-names-qualified-by-their-owner.md)                        | Versions run on three axes, and names are qualified by their owner                                                                                                                                      | accepted |
| [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)         | The Rust side owns each router's state in one task, starts each operation as it is made, composes traits, forbids unsafe code, takes two parameters and an options struct, and builds without a warning | accepted |

### How the repository decides

| #                                                                                                                  | Decision                                                                                                                     | Status   |
| ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | -------- |
| [0006](0006-a-rule-has-its-gate.md)                                                                                | A rule has its gate, or it is a preference                                                                                   | accepted |
| [0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)                                                    | The repository follows Conventional Commits, git-flow and Keep a Changelog, and what the languages share meets the Tenth Man | accepted |
| [0055](0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md)                    | beadc's image is published on GitHub's container registry at each release, under beadc's version, attested and signed        | accepted |
| [0061](0061-the-libraries-are-attached-to-each-github-release-summed-and-attested-and-rust-is-taken-by-its-tag.md) | The libraries are attached to each GitHub Release, summed and attested, and Rust is taken by its tag                         | accepted |

## Writing one

The next decision is 0065. Its file is `NNNN-the-decision-in-a-few-words.md`, and its title states
the decision, not its subject. The title may grow with the record; the file's name stays, unless it
would mislead.

Under the title, a **Status** (accepted, or what replaced it) and a **Scope**: what the decision
binds — the spec's sections, the files, the sides — and, where a part of it is another record's,
which. Then Nygard's shape, trimmed to what gets read:

- **Context**: the forces — a standard, a platform's behaviour with its version, a measure, where
  Bead goes — and the options not taken, each described for what it is.
- **Decision**: each choice and its reason, in the present tense. The rule is the spec's: a record
  names its clause rather than restating it.
- **Consequences**: what the decision costs, what it makes impossible, and its gate, or who holds it
  where no tool can ([0006](0006-a-rule-has-its-gate.md)).
- **The Tenth Man**, for a decision the languages share
  ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)): one intro, then its rounds in
  their order, each under a plain heading, a table of objections in their words and the answer that
  holds, accepted or refused with its reason. A row a later row replaced is dropped. A record
  without the section meets the Tenth Man at the next change of its decision.

Four things keep these worth reading. **State the cost**: a decision with no consequence is a
preference. **Give the number** where there is one: the sentence that survives a year is the one
with a measurement in it. **Keep history out**: no list of what lands, no column of how things
stood, no "today" and no "yet"; the CHANGELOG says what changed, and the commits how. **Say what is
ahead plainly**: no date, condition or version it waits on, in the same words in every document
that names it; a version's semantics, what a minor may remove before 1.0.0, stays.

A record cites what a reader of the repository can open: the spec, the conformance files, the code,
the other records. A part the repository does not hold is bound by constraint, in the present, and
named under [Where Bead goes](#where-bead-goes); a gate that does not run is among
[0006](0006-a-rule-has-its-gate.md)'s gates owed.

A change of anything the languages share — the protocol, a name, a behaviour — keeps the Tenth
Man's objections and their answers in the repository
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)): in the record it writes; in the
one whose decision it changes, which gains the round; or, for a change of the spec, its files or
their gates that changes no decision, in the record whose Scope holds what it changes. A change that
changes several records keeps its round in the first it names, the others pointing to it. A record
lands with the spec, the conformance files and every implementation it changes; add it to the table
above, under its theme, in the same change.
