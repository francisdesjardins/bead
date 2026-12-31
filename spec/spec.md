# Bead

What every implementation of Bead does, stated once. The key words "MUST", "MUST NOT", "REQUIRED",
"SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and
"OPTIONAL" in this document are to be interpreted as described in
[BCP 14](https://www.rfc-editor.org/info/bcp14) [[RFC 2119](https://www.rfc-editor.org/rfc/rfc2119)]
[[RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)] when, and only when, they appear in all
capitals, as shown here.

Each file of entries is named, on a line of its own, by a section whose clauses it plays, a group
of [`vectors.json`](vectors.json) by its name, and each entry cites the units it checks:
[`units.txt`](units.txt) lists every unit, whether an entry cites it or why none does, and the hash
of its text. The clock cases of
[`clocks.json`](clocks.json) cite none, and no section names them: they hold every side's test clock
to one meaning of `advance`. The why of each rule is in the decisions:

- [0001](../docs/decisions/0001-the-envelope-sits-at-fixed-offsets.md): the envelope, its calls, its
  transfers, its cancel, and what a transport owes;
- [0002](../docs/decisions/0002-a-subscription-goes-at-its-clients-pace.md): pacing, section 11;
- [0010](../docs/decisions/0010-a-request-presents-a-credential-of-a-scheme.md): a credential and
  its session, section 13;
- [0011](../docs/decisions/0011-every-side-takes-its-time-from-a-clock-it-is-given.md): the clock a
  side runs on, and a timer it refuses, sections 10.3, 12.8, 12.9, 13.7 and 13.10;
- [0012](../docs/decisions/0012-a-listen-held-is-not-silence.md): a connection's timeouts, sections
  13 and 15;
- [0014](../docs/decisions/0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md): a
  duration, section 1.4;
- [0016](../docs/decisions/0016-a-json-payload-has-one-form-whichever-side-writes-it.md): payloads,
  section 17;
- [0017](../docs/decisions/0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md):
  identities, section 16;
- [0018](../docs/decisions/0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md):
  a procedure's kind, section 16;
- [0019](../docs/decisions/0019-a-relay-terminates-each-leg-and-routes-nothing-past-it.md): relays,
  section 14;
- [0020](../docs/decisions/0020-http-draws-a-connection-by-a-token-and-a-listen-holds-it.md): HTTP,
  section 15;
- [0021](../docs/decisions/0021-a-broker-is-a-transport-and-bead-is-never-a-network.md): a broker,
  section 15;
- [0022](../docs/decisions/0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md):
  the blueprint, the interop's files and their schema, sections 16 and 17;
- [0023](../docs/decisions/0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md):
  a listener that throws, sections 9.0 and 15.1, and a transport's stop, section 15;
- [0024](../docs/decisions/0024-a-server-takes-the-loopbacks-names-ip-literals-and-the-hosts-it-is-told.md):
  a server's hosts, the address it listens on, and a request's authority, section 15;
- [0025](../docs/decisions/0025-a-transport-draws-each-connections-handle-and-gives-none-twice.md): a
  connection's handle, section 15;
- [0026](../docs/decisions/0026-a-server-tells-each-refusal-it-judges-and-a-client-names-the-one-it-reads.md):
  a refusal a server tells, the fields it takes, and what a client names of one, section 15;
- [0027](../docs/decisions/0027-an-http-server-answers-cors-to-the-origins-it-names-and-to-no-other.md):
  CORS over HTTP, to the origins a server names, section 15;
- [0028](../docs/decisions/0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md):
  a `proto` payload's records, read against its message before its library, section 17.9;
- [0029](../docs/decisions/0029-a-listen-names-its-cursor-and-its-wait-in-fields-of-its-own.md): a
  listen's cursor and wait in fields, section 15.9;
- [0030](../docs/decisions/0030-a-server-believes-x-forwarded-for-from-the-proxies-it-names-and-counts.md):
  a client's address behind the proxies a server names and those it counts, section 15.12;
- [0031](../docs/decisions/0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md):
  the `proto` encoding, section 17.9;
- [0032](../docs/decisions/0032-a-websocket-upgrade-from-no-page-carries-its-credential-beside-every-envelope.md):
  a WebSocket upgrade's credential, and a client that follows no redirect, section 15;
- [0033](../docs/decisions/0033-a-side-bounds-what-a-peer-holds-of-it.md): what a side holds of a
  peer — the calls it answers on a connection, a request's bytes, a WebSocket server's connections,
  what waits for a socket, a request that trickles — sections 9, 12 and 15;
- [0034](../docs/decisions/0034-a-server-tells-each-access-it-refuses-never-the-credential.md): an
  access a server refuses, told, section 13.12;
- [0035](../docs/decisions/0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md):
  payload rules, section 18;
- [0036](../docs/decisions/0036-an-in-memory-transport-connects-two-routers-of-one-process.md): the
  in-memory transport, section 15.13;
- [0037](../docs/decisions/0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md):
  a procedure also an HTTP route, its gateway one more client of its server, stated in the
  companion `transcoding.md`;
- [0038](../docs/decisions/0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md):
  a broker's participants, a connection placed once at its open and named by both its ends, its
  three legs and its end, section 15;
- [0039](../docs/decisions/0039-a-brokers-transport-numbers-its-parcels-and-sends-an-envelope-in-parts-under-its-peers-bound.md):
  a broker's parcels, their sequences, copies and losses, and an envelope in parts, section 15;
- [0040](../docs/decisions/0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md):
  a broker's adapter and the in-memory broker, and the credit, the credential and the heartbeat
  Bead keeps over a broker, section 15;
- [0041](../docs/decisions/0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md):
  MQTT 5's binding of a broker, section 15;
- [0042](../docs/decisions/0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md):
  a `proto` message that leaves a required field unset, and a closed enum's undeclared number,
  section 17.9;
- [0043](../docs/decisions/0043-over-amqp-1-0-a-participant-is-one-connection-whose-exclusive-inbox-ends-with-it-and-a-parcel-one-message-of-one-profile-each-counted-to-its-byte.md):
  AMQP 1.0's binding of a broker, on RabbitMQ 4, section 15;
- [0045](../docs/decisions/0045-a-router-takes-what-its-application-makes-in-one-queue-behind-the-turn-that-tells-it.md):
  what an application makes from within a telling, a call made before a dispose and one made after,
  and a publisher's order in the in-memory broker, sections 9.0, 9.1 and 15.24;
- [0046](../docs/decisions/0046-a-router-paces-each-connections-reads-by-what-it-has-not-taken.md):
  a connection's reads paced by what its router has not taken, sections 15.5 to 15.7, 15.12, 15.19
  and 15.23;
- [0048](../docs/decisions/0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md):
  the procedures a server's transport takes, sections 9.2, 9.11, 9.12, 15.1 and 15.14;
- [0049](../docs/decisions/0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md):
  a request's target, read as a page's browser writes it, and a WebSocket's text message at its
  router, sections 15.2 and 15.12;
- [0053](../docs/decisions/0053-a-client-presents-the-tls-certificate-and-trusts-the-authorities-its-application-names-in-one-shape-on-every-side.md):
  a client's TLS, the authorities it trusts and the certificate it presents, section 15.39;
- [0054](../docs/decisions/0054-a-client-connects-the-loopbacks-names-to-the-loopback-itself-through-no-resolver-and-no-proxy.md):
  a client's connect of a host on the loopback, to the loopback itself, through no resolver and
  no proxy, sections 13.4 and 15.12;
- [0056](../docs/decisions/0056-a-websocket-server-holds-a-message-partway-to-a-budget-and-a-rate-and-every-side-reads-its-frames-at-their-heads.md):
  a WebSocket message held partway to a budget and a rate, its frames read at their heads, sections
  15.3 and 15.12;
- [0058](../docs/decisions/0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md):
  a server's transport over a participant given one name twice, refused, section 15.16;
- [0059](../docs/decisions/0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md):
  a client's dispose, which lets its router finish, then ends its transport for good, section
  15.15;
- [0060](../docs/decisions/0060-a-failures-detail-goes-into-its-errors-message-escaped-as-a-json-string-holds-it.md):
  a failure's detail in its error's message, sections 7.7 and 7.8;
- [0062](../docs/decisions/0062-a-server-takes-several-transports-through-one.md): the joined
  transport, and a list's refusals judged rule by rule, section 15.14.

**Version: 0.25.0**, of layout `0xA1`, its broker parcels of layout `0xB1`. Each of its
conformance files repeats it as its `specVersion`, and follows its schema in
[`schemas/`](schemas/). It moves by [Semantic Versioning](https://semver.org/spec/v2.0.0.html) at
0.x, without pre-releases
([0008](../docs/decisions/0008-three-version-axes-and-names-qualified-by-their-owner.md)): the
minor when an implementation that conforms to its last version must change to conform to this one,
the patch when one that conforms passes unchanged. The interop's blueprint,
[`interop-blueprint.json`](interop-blueprint.json), and what its service does,
[`interop-service.json`](interop-service.json), are files of this version, which the conversations
play. **Status: every section is written.**

What a side traces, filters and counts beside the wire is stated apart, under a version of its own,
in its companion [`debugging.md`](debugging.md), whether a side builds those or leaves them out.
What a side's gateway answers over HTTP of its procedures is stated apart, under a version of its
own, in its companion [`transcoding.md`](transcoding.md), whether a side offers one or not. A side
conforms to the wire by sections 1 to 15, for each transport it offers, a broker's binding among
them, to what it declares by section 16, to what its codecs write and read by section 17, for each
encoding it offers, and to its procedures' rules by section 18: a relay, which reads no payload,
offers none. A side does what each entry of the files that play those sections says, the clock cases
holding `advance` to one meaning, but an entry whose `differs` names a row of the support matrix,
[`docs/support.md`](../docs/support.md), and the side's language. A unit no entry cites binds it all
the same.

## 1. Conventions

_Durations: `spec/durations.json`._

1.1. Every integer is unsigned, in network byte order: its most significant byte first.

1.2. A 64-bit field — a chunk's offset, a credit's end, a transfer's total — MUST hold at most
2⁵³ − 1. A writer MUST NOT write more, and a reader MUST refuse more with `ENVELOPE_MALFORMED`: an
implementation whose numbers are IEEE 754 doubles then reads every value exactly.

1.3. An envelope carries no length of its own. Its transport delimits it, as WebSocket does a
message.

1.4. A duration an application gives a side, as an option or an argument — a call's timeout, a
limit, a session's or a transport's bound, a delay — is held as a whole number of milliseconds from
1 to 2³¹ − 1, as every platform's timers hold one alike, a fraction rounded to the nearest, a half
up. A side MUST refuse one that, as given, is under a millisecond or past 2³¹ − 1, a delay's 0
aside, and a value that is no number: NaN, or a string or a boolean, as a limit read from JSON may
be. A timeout or a bound is never 0, and may be without end but where its place says it is never
without end; one not given is its default. A delay — a wait before an act: a pause, a reconnection's
wait, the `wait` a client's listens ask (section 15.10) — is never without end, and takes 0 as at
once, arming no timer; a reconnection whose wait is 0 makes its next attempt in a later turn of its
platform than the one its last attempt failed in.

## 2. The prefix

_Vectors: `prefixes`, `prefixRefusals`._

2.1. Every envelope starts with 8 bytes, which every layout keeps where they are: the layout
(byte 0), the kind (byte 1), the flags (byte 2), the header's length in 4-byte words (byte 3), and
the call id (bytes 4 to 7).

2.2. A message of fewer than 8 bytes, or whose first byte is outside 0xA1–0xAF, is not an envelope.
A reader MUST refuse it with `ENVELOPE_MALFORMED`.

2.3. This document describes layout 0xA1. 0xA2 to 0xAF are the layouts to come: a reader MUST refuse
one with `LAYOUT_UNSUPPORTED`, and MUST give the layouts it reads as the failure's detail, each `0x`
and its two upper-case hexadecimal digits, ascending, a comma and a space between: `0xA1`.

2.4. A reader MUST read the prefix of a layout to come — its kind and its call id — since whether a
refusal is answered depends on them (section 9).

## 3. Kinds

_Vectors: `headers`, `reads`, `headerRefusals`._

3.1. The kinds of this layout, and the part of the header each has after the prefix:

| Kind           | Byte | Its own part                     | Header, without blocks |
| -------------- | ---- | -------------------------------- | ---------------------- |
| `REQUEST`      | 0x10 | service id u16, procedure id u16 | 12 bytes               |
| `RESULT`       | 0x11 | —                                | 8 bytes                |
| `FAILURE`      | 0x12 | —                                | 8 bytes                |
| `NOTIFICATION` | 0x13 | —                                | 8 bytes                |
| `CHUNK`        | 0x14 | offset u64                       | 16 bytes               |
| `CREDIT`       | 0x15 | credit end u64                   | 16 bytes               |
| `CANCEL`       | 0x16 | —                                | 8 bytes                |

3.2. 0x00 to 0x0F are never a kind: a reader MUST refuse them with `ENVELOPE_MALFORMED`.

3.3. 0x17 to 0x7F are the kinds to come: a reader MUST refuse them with `KIND_UNSUPPORTED`.

3.4. 0x80 to 0xFF are advisory: a reader MUST skip the envelope, whatever follows its kind, and MUST
NOT answer it.

3.5. A call id is never 0: a reader MUST refuse it with `ENVELOPE_MALFORMED`. A call id is odd when
a client opened the call and even when a server did, so the two sides never draw the same one. A
subscription's notifications carry the call id of the request that opened it.

## 4. Flags and blocks

_Vectors: `headers`, `reads`, `headerRefusals`._

4.1. The low nibble of the flags adds blocks, laid out after the kind's own part in the order of
their bits: `DESTINATION` 0x02 (4 bytes), `TRANSFER` 0x04 (8 bytes), then `CREDENTIAL` 0x08 (4 bytes
and its credential, to the next 4-byte word), the last block and the one whose length varies. 0x01
is kept for a block to come. The high nibble adds none: `SUBSCRIPTION` 0x10, `PACED` 0x20, `MORE`
0x40, and 0x80 is kept. A header's length follows from its kind, `flags & 0x0F`, and, with
`CREDENTIAL`, the length its block states.

4.2. Each kind takes these flags, and a reader MUST refuse any other with `ENVELOPE_MALFORMED`, kept
bits included:

| Kind           | Flags it takes                                                   |
| -------------- | ---------------------------------------------------------------- |
| `REQUEST`      | `DESTINATION`, `TRANSFER`, `CREDENTIAL`, `SUBSCRIPTION`, `PACED` |
| `RESULT`       | `TRANSFER`, `CREDENTIAL`                                         |
| `FAILURE`      | `CREDENTIAL`                                                     |
| `NOTIFICATION` | none                                                             |
| `CHUNK`        | `MORE`                                                           |
| `CREDIT`       | `PACED`                                                          |
| `CANCEL`       | none                                                             |

4.3. The header's length, byte 3 times 4, MUST be the prefix, the kind's own part and its blocks, to
the end of the `CREDENTIAL` block's padding, and MUST NOT run past the message: 1,020 bytes at most,
the 255 words byte 3 counts. A reader MUST refuse any other with `ENVELOPE_MALFORMED`, as it does a
header whose length does not hold the first 4 bytes of its `CREDENTIAL` block, which state that
block's length.

4.4. `CREDENTIAL`: a credential of a scheme, laid out as a TLS extension is
([RFC 8446 §4.2](https://www.rfc-editor.org/rfc/rfc8446#section-4.2)): its credential scheme on 2
bytes, its length on 2, the credential's bytes, then zero bytes to the next 4-byte word. A
credential scheme names a format, as HTTP's authentication scheme does
([RFC 9110 §11.1](https://www.rfc-editor.org/rfc/rfc9110#section-11.1)), so a side never reads the
bytes to learn what they are. A request presents a credential, and an answer announces its
connection's session (section 13.3):

| Scheme      | Name        | Its bytes                                   | Length                      | On a request | On a result or a failure              |
| ----------- | ----------- | ------------------------------------------- | --------------------------- | ------------ | ------------------------------------- |
| 0           | `NONE`      | none                                        | 0                           | malformed    | taken: its connection's session ended |
| 1           | `OPAQUE`    | a session's token (section 13.2)            | 16, never all zero          | taken        | taken                                 |
| 2           | `JWT`       | a token in JWS Compact Serialization        | 1 to what the header leaves | taken        | malformed                             |
| 3           | `ELSEWHERE` | none: its credential is not in the envelope | 0                           | taken        | malformed                             |
| 4 to 65,535 | to come     | a format to come's, read whole              | 0 to what the header leaves | taken        | malformed                             |

A `JWT`'s bytes are its token's characters, base64url and periods, as JWS Compact Serialization
writes them ([RFC 7515 §7.1](https://www.rfc-editor.org/rfc/rfc7515#section-7.1)). What the header
leaves a credential is its 1,020 bytes less all that comes before: 1,004 bytes on a request with no
other block, 992 on one with a destination and a total. Once the header's length holds the block
(section 4.3), a reader MUST refuse with `ENVELOPE_MALFORMED`, in this order, a scheme on a kind
that does not take it; a length that is not its scheme's, or an `OPAQUE` of 16 zero bytes; padding
that is not zero.

4.5. `DESTINATION`: what the request is for behind the peer that takes it, never 0. A reader MUST
refuse 0 with `ENVELOPE_MALFORMED`. An answer names its call alone, and carries none.

4.6. `TRANSFER`: the total of a payload sent in parts, which the envelope's own payload starts.
Section 12 states the rest.

4.7. A procedure id is never 0: a reader MUST refuse it with `ENVELOPE_MALFORMED`. A service id of
0, the protocol's own (section 16.3), is read, and routed as any other.

4.8. `SUBSCRIPTION` says the request opens a subscription. `PACED` on a request asks for its
notifications at the client's pace, and MUST come with `SUBSCRIPTION`: a reader MUST refuse it alone
with `ENVELOPE_MALFORMED`. `PACED` on a credit says it counts notifications, not bytes.

4.9. `MORE` on a chunk says more chunks follow it; without it, the chunk is the last.

4.10. A writer MUST NOT write what a reader refuses: no call id, destination id or procedure id of
0, no service id of 0 but with a procedure section 16.3 defines, no flag a kind does not take, no
credential of a scheme its kind does not take — `NONE` on a request, any but `OPAQUE` and `NONE` on
an answer — nor of a length not its scheme's, no `OPAQUE` of 16 zero bytes, and no header past 1,020
bytes.

## 5. Reading an envelope

_Vectors: `headerRefusals`, `envelopeRefusals`, `reads`._

5.1. A reader MUST check an envelope in this order, and refuse it with the first check that fails:

1. 8 bytes at least, and a first byte from 0xA1 to 0xAF; else `ENVELOPE_MALFORMED`.
2. No more bytes than the reader takes; else `ENVELOPE_TOO_LARGE`.
3. Layout 0xA1; else `LAYOUT_UNSUPPORTED`.
4. A kind from 0x80: the envelope is skipped, and nothing after it is checked.
5. A kind from 0x10; else `ENVELOPE_MALFORMED`.
6. A kind of section 3.1; else `KIND_UNSUPPORTED`.
7. Everything else, the header's length among it, which its kind, its flags and its `CREDENTIAL`
   block's own length give; else `ENVELOPE_MALFORMED`.

5.2. Within step 7 every check refuses with the same code. Its detail says which check failed
(section 7.6). Where more than one fails, which one it names is the reader's own, but within a
`CREDENTIAL` block, whose checks section 4.4 orders.

## 6. What follows the header

_Vectors: `envelopes`, `envelopeRefusals`._

6.1. A request, a result and a notification carry their payload, which MAY be empty. With
`TRANSFER`, it is the transfer's first bytes. Section 17 says how its procedure reads and writes a
payload.

6.2. A failure carries its record (section 7).

6.3. A chunk carries one byte at least: a reader MUST refuse it without one with
`ENVELOPE_MALFORMED`, and a writer MUST NOT write one.

6.4. A credit and a cancel carry nothing: a reader MUST refuse a byte after their header with
`ENVELOPE_MALFORMED`.

## 7. A failure's record

_Vectors: `failures`, `failureRefusals`, `envelopes`, `escapedDetails`._

7.1. A failure's record is its code (u16), the relays it crossed (u8), its flags (u8), then its
detail, in UTF-8, to the end of the envelope.

7.2. A code is never 0. Flag 0x01 says the code is the procedure's own, an application failure;
without it, the code is the protocol's (section 8). A reader MUST refuse fewer than 4 bytes, a code
of 0, or any other flag, with `ENVELOPE_MALFORMED`.

7.3. A reader MUST cut the detail at `maximumDetailBytes` — 1,024 by default — back to the start of
the character the cut fell in. It MUST keep a leading U+FEFF as a character, and MUST read bytes
that are not UTF-8 as U+FFFD, as the WHATWG Encoding Standard decodes them, rather than refuse the
failure they explain.

7.4. A writer MUST cut the detail at `maximumDetailBytes`, and at `maximumEnvelopeBytes` less 32
bytes — its prefix, an announcement's block and its record — on a character's boundary, and write a
lone surrogate as U+FFFD.

7.5. A relay that passes a failure on writes one relay more than it received. The side that raised
a failure is deduced, never sent: a failure received with no relay is the peer's.

7.6. A failure's detail is for a person: its requester acts on its code alone
([RFC 9457 §3.1.4](https://www.rfc-editor.org/rfc/rfc9457#section-3.1.4)), but for
`PAYLOAD_INVALID`'s. A failure's record has no place but its detail for a request's violations, so
section 18.6 writes them there, for a reader to read as section 18.7 does. A gateway carries them
apart from its problem's `detail`, in its `errors` (`transcoding.md` section 7.4), as RFC 9457
§3.1.4 recommends. Where this document gives a detail's words, a side MUST write them as given.
Where it gives none, the words are the side's own, and every side writes those its conformance
files give.

7.7. A side writes a failure's detail into the message of the error that is that failure, so that
whoever logs or prints that message writes one line, and no terminal acts on a peer's control
sequence ([CWE-117](https://cwe.mitre.org/data/definitions/117.html),
[CWE-150](https://cwe.mitre.org/data/definitions/150.html)). A `PAYLOAD_INVALID`'s detail that gives
a violation or a closing line (section 18.7) is written as section 7.8 has it, unless a text other
than one U+000A follows its closing line. That detail and any other are written escaped, whole: as
section 17.7 writes a string between its quotation marks, with U+007F to U+009F, U+2028, U+2029,
U+202A to U+202E and U+2066 to U+2069 as `\u` and four lower-case hexadecimal digits too, so that a
JSON reader reads the detail back between quotation marks. The error keeps the detail as it is. The
message is for a person: a program reads the failure's code, and `PAYLOAD_INVALID`'s violations as
section 18.7 reads them.

7.8. The violations a detail gives are written on one line, in ABNF
([RFC 5234](https://www.rfc-editor.org/rfc/rfc5234)) with its case-sensitive strings
([RFC 7405](https://www.rfc-editor.org/rfc/rfc7405)):

```abnf
line       = violations [ ending ] / none
violations = violation *( "; " violation )
violation  = said [ " (" rule ")" ] / "(" [ rule ] ")"
said       = field [ ": " words ] / words
field      = path / %s"key" [ %s" of " path ]
ending     = %s", and " count %s" more" / %s", then stopped" / %s", the count not given"
none       = %s"no violation written" [ ", " count %s" left out" / %s", stopped at the first" ]
count      = %x31-39 *DIGIT
```

`path` is the violation's `fieldPath`, `words` its `message`, given by its rule where it goes
without (section 18.7), and `rule` its `ruleId`. Each is escaped as section 7.7 escapes a detail,
and left out where it is absent or empty. `key` opens the field of a violation of a map's key. A
closing line that counts N violations left out ends the line with N, and one of 0 with nothing; one
that says its side stopped ends it so; and a detail with no closing line ends with
`, the count not given`. `none` is the line of a closing line alone.

## 8. The protocol's codes

_Vectors: every refusal._

8.1. The protocol's codes come in blocks of 16, by how far a request went: the envelope (1 to 15),
its route (16 to 31), its admission (32 to 47), its payload (48 to 63), then its procedure (64 to
79). A code read that none of these names is kept as a number.

| Code | Name                       | Code | Name                     |
| ---- | -------------------------- | ---- | ------------------------ |
| 1    | `ENVELOPE_MALFORMED`       | 32   | `SESSION_REQUIRED`       |
| 2    | `LAYOUT_UNSUPPORTED`       | 33   | `ACCESS_DENIED`          |
| 3    | `KIND_UNSUPPORTED`         | 34   | `PAYLOAD_TOO_LARGE`      |
| 4    | `ENVELOPE_TOO_LARGE`       | 35   | `CAPACITY_EXCEEDED`      |
| 16   | `DESTINATION_UNKNOWN`      | 36   | `CREDENTIAL_UNSUPPORTED` |
| 17   | `DESTINATION_UNREACHABLE`  | 48   | `CHUNK_INVALID`          |
| 18   | `SERVICE_UNKNOWN`          | 49   | `CREDIT_EXCEEDED`        |
| 19   | `PROCEDURE_UNKNOWN`        | 50   | `PAYLOAD_UNDECODABLE`    |
| 20   | `CALL_UNKNOWN`             | 51   | `TRANSFER_STALLED`       |
| 21   | `SUBSCRIPTION_UNKNOWN`     | 52   | `PAYLOAD_INVALID`        |
| 22   | `SUBSCRIPTION_UNSUPPORTED` | 64   | `PROCEDURE_FAILED`       |
|      |                            | 65   | `DESTINATION_LOST`       |

8.2. `CAPACITY_EXCEEDED` says that the receiver holds as much as a bound of its own lets it, and
takes no more: a request past the calls it answers on its connection at once, or past twice as many
with the calls whose resolvers outlive them (section 9.2, step 3), a notification past its
subscription's queue (section 11.10), a transfer past those its connection receives at once, or
past twice as many with those whose resolvers outlive their calls (section 12.3), or that waited for
the budget past its bound (section 12.4), a call past those that wait for an issuer's deadline
(section 13.9). A requester gives it, too, to a call of its own it has no call id free for, or that
would pass the calls its peer answers at once (section 9.1), and ends with it a call whose result's
transfer waited for its budget past that bound, after its procedure ran (section 12.4). It says
nothing against the call's credential, and withdraws none (section 13.4).

## 9. Calls and answers

_Conversations: `spec/conversations.json`._

9.0. What a side _reports_ it tells its application — an error it raises, with the connection it
came on — and puts nothing on the wire. What it _answers_ goes back on the wire, as a failure on the
call id. What it _drops in silence_ it does neither. A failure a side answers for an error of its
own — a resolver that throws, a verifier or an admission that fails, a result it cannot send, a
transfer's timer its clock refuses (section 12.8), what its transport throws as it is asked about a
connection, a relay's target or a procedure, an answer leg A cannot carry (section 14.5), an
envelope's or a payload's codec that throws other than its refusal (sections 9.6 and 17.2) — MUST
NOT carry any detail of that error, an exception's message least of all: the error is reported, that
of a result cut short as section 12.7 says, and `PROCEDURE_FAILED` so answered carries no detail.
Its code alone tells the requester how far its call went (section 8.1), as a generic message is all
an unexpected error returns to its consumer in OWASP's Application Security Verification Standard
([ASVS 5.0
§16.5.1](https://github.com/OWASP/ASVS/blob/v5.0.0/5.0/en/0x25-V16-Security-Logging-and-Error-Handling.md)).
A side tells its application what it reports in the turn that raised it, as it does all it tells it,
an envelope it traces among them. What that application does with the side from within a telling — a
call, a notification, a cancel it makes, an envelope its transport carries, a connection let go, its
dispose — the side takes in a later turn, never within that one, as section 15.13 hands an envelope
on: behind what that turn sends, and among what that turn defers in the order it was deferred. The
same holds within a call the side makes to its application as a turn runs, whether for its answer —
an admission, a notification's filter, a verifier, the session of a call or its token — or to tell
it a call id drawn, a request gone or a call's signal aborted. What such a call returns or throws is
taken as its own section says. A report never changes what its turn answers.

A side tells the events of a connection's session in the order they happen, each to every listener
before the next: what a listener makes happen to that session is told behind the event under way. An
event goes to the listeners there are as its telling starts: one taken off since it happened does not
hear it, and one added since does. What a listener does with the side as a message moves that
session's activity goes behind what the message's turn sends, and ahead of what it defers; a call it
makes to a connection that closed fails before it goes. A call runs in the session its message came
in, whatever ended it since, a listener of that event or the turn of a message ahead of it, and a
notification's filters read each connection's session as the notification's turn found it.

A side calls each listener of an event it tells its application within a guard: an event of its
transport, its router, its services, its sessions or its trace. What one throws is reported once,
with the connection the event names, if any; the listeners after it are called all the same, and the
side goes on as if it returned: no call, notification, session or timer changes its outcome. A
transport reports what a listener of its events throws (section 15.1), a broker's participant what a
listener of its trace throws (`debugging.md` 13.9), and the router the rest. A side awaits nothing a
listener returns: what it settles to later is its platform's. A notification's callback is awaited:
each is called whatever the others do, one that throws before it returns is reported then and has
settled, and the notification settles once each has (section 11.11). What a listener of an `error`
event throws is dropped (section 15.1).

9.1. A call is a request and its answer, under one call id on one connection. Either side opens
calls: a client its requests, a server its commands to a client. A call its application makes before
it disposes of the side goes. One made after fails before it goes, and its failure says it was never
sent. A call cancelled before it goes is not sent. What comes first ends a call, gone or not: its
caller's cancel, its connection's close (section 9.10) or its side's dispose. So one cancelled once
its side is disposed of fails as the dispose fails it. A requester draws its call ids in its own
parity (section 3.5), from the first again once past the last, and skips those it waits on, those it
reserved (section 10) and those it holds otherwise, a subscription's. A requester with no call id free in its parity fails its
call before it goes, with `CAPACITY_EXCEEDED`. So does a requester whose calls waiting on the
connection number `maximumAnsweringCalls` (section 12.2), drawing no call id, as an HTTP/2 endpoint
never passes the streams its peer lets it open
([RFC 9113 §5.1.2](https://www.rfc-editor.org/rfc/rfc9113#section-5.1.2)): a call that waits counts
from the turn it goes, or from the turn it is made where it waits for its connection to authenticate
(section 13.14, item 2), until its answer is wholly received, it is cancelled, or its connection
closes, a subscription once answered not among them. What this section says of a side receiving a
request holds for a client receiving a command alike.

9.2. A side receiving a request of this layout MUST take these steps in this order, and stop at the
first that applies:

1. A call id of the receiver's own parity: the request would answer another call. It MUST NOT be
   answered, and is reported as `ENVELOPE_MALFORMED`.
2. A call id open already — a call still to be answered, or one held as a subscription: the same.
3. A request that comes while the calls the receiver answers on its connection number
   `maximumAnsweringCalls` (section 12.2), or while those calls and the calls on it whose
   resolvers outlive them number twice as many, is answered with `CAPACITY_EXCEEDED`, before
   anything else of it is read, as an HTTP/2 endpoint refuses a stream past those it lets its
   peer open ([RFC 9113 §5.1.2](https://www.rfc-editor.org/rfc/rfc9113#section-5.1.2),
   [§8.7](https://www.rfc-editor.org/rfc/rfc9113#section-8.7)). A call is answered from the turn
   its request opens it until its answer is wholly sent — a whole answer handed to its transport,
   or the last chunk of its result's transfer — its cancel comes (section 10.2) or its connection
   closes (section 9.10), its credential resolving and its transfer coming among it; a
   subscription once answered, a call id reserved and a call abandoned (section 12.9) take no
   place there, which sections 11.3, 11.10 and 12.9 bound. A call's resolver, or its verifier
   while its credential resolves, _outlives_ the call when it still runs once the call ended,
   answered or cancelled, a subscription's among them, and counts on its connection until it
   settles, against HTTP/2's Rapid Reset (CVE-2023-44487): a peer that sends a request then its
   cancel, again and again, has no more resolvers run on a connection than twice the bound. A
   call whose resolver outlives it holds no call id and is answered nothing. A receiver that
   answers `CAPACITY_EXCEEDED` past the second count to twice `maximumAnsweringCalls` requests in
   a row on a connection, none admitted between them, closes that connection once the last
   refusal is handed to its transport, and reports it, as RFC 9113 §10.5 lets an HTTP/2 endpoint
   treat "activity that is suspicious as a connection error" of type `ENHANCE_YOUR_CALM`
   ([RFC 9113 §10.5](https://www.rfc-editor.org/rfc/rfc9113#section-10.5)).
4. A destination, named to a receiver that relays nothing (section 14.1): answered with
   `DESTINATION_UNKNOWN`.
5. No resolver for its service among those its connection's transport takes (section 9.11):
   `SERVICE_UNKNOWN`; for its procedure in a service known there: `PROCEDURE_UNKNOWN`. Its
   detail MUST be `no service <service id>`, or `no procedure <procedure id> in service
   <service id>`, each id in decimal: `no service 9`, `no procedure 99 in service 1`.
6. Its credential, then its admission, in this order, which read its header, never its payload,
   each refusal told as section 13.12 says:
   1. a credential scheme the receiver takes none of — one to come, or one it has no verifier for:
      answered with `CREDENTIAL_UNSUPPORTED`, whose detail MUST name the schemes it takes, as a
      401 names its own in `WWW-Authenticate`
      ([RFC 9110 §11.6.1](https://www.rfc-editor.org/rfc/rfc9110#section-11.6.1)), so its requester
      presents another: their names, in the order of their numbers, a comma and a space between —
      `OPAQUE, JWT, ELSEWHERE` from a receiver that takes them all;
   2. its credential, resolved to the call's session (section 13.1): none, to its connection's
      session, or to none when the connection has none; `OPAQUE`, to its connection's session when
      the token is that session's, compared in constant time; `JWT`, to the session its claims carry
      once it verifies (section 13.8); `ELSEWHERE`, to the session the receiver's verifier makes of
      what its transport carried. A credential that does not resolve, or an `ELSEWHERE` whose
      transport carried nothing, is answered with `SESSION_REQUIRED`, whatever the procedure
      requires; its detail MUST say whether no credential came or one came and did not hold:
      `no credential came`, or `the credential does not hold`. A verifier that fails — it throws
      or rejects, its key set's ask fails, unreached or unsettled as its deadline is reached
      (section 13.9) — is answered with `PROCEDURE_FAILED`, and reported, never with
      `SESSION_REQUIRED`, which would have its requester withdraw a credential that holds
      (section 13.4). A `JWT` that would wait for its issuer's deadline past the calls the
      receiver lets wait for it, as it comes or as an answer moves it there (section 13.9), is
      answered with `CAPACITY_EXCEEDED`, in the turn it would have waited, and not reported:
      nothing failed, and its requester withdraws nothing (section 8.2);
   3. its admission, synchronous, on the call's session: answered with the admission's failure —
      `SESSION_REQUIRED`, `ACCESS_DENIED`, or another of the admission's block; `PROCEDURE_FAILED`
      when the admission itself fails. An admission MAY hold several rules. The receiver MUST ask
      them one after the other, in the order the procedure gives them, each on that same session:
      the first that refuses answers the call, with its own failure and its own detail; the first
      that fails, with `PROCEDURE_FAILED`, as above; and none after it is asked. Neither an admission nor a resolver answers
      `SESSION_REQUIRED` to a call that presented a credential: the receiver answers theirs to such
      a call with `ACCESS_DENIED`, its detail kept, since the credential may hold and its requester
      would withdraw it. The refusal of a destination behind a relay goes on as it came (section
      14.5). `SESSION_REQUIRED` stays for a credential that does not resolve, at the second step,
      and for a call that presented none, as an invalid token is answered 401 and a token short of
      its scope 403 ([RFC 6750 §3.1](https://www.rfc-editor.org/rfc/rfc6750#section-3.1)).
7. A subscription opened on a connection that carries nothing back: `SUBSCRIPTION_UNSUPPORTED`.
8. A payload, or the total a transfer declares, past the procedure's limit or the receiver's:
   `PAYLOAD_TOO_LARGE`. A transfer the receiver takes none of: the same.
9. Otherwise the request is dispatched once its payload is whole: read (section 17), judged by
   its rules (section 18), then handed to its resolver, with its call's session. A call that
   ended before its resolver's turn came hands it nothing.

A credential's resolution MAY wait — a `JWT` verified by Web Crypto, a key set asked for a key, a
service asked whether a token holds — and the admission after it does not. A request presenting
none or `OPAQUE` resolves in the turn it came; one presenting `JWT` or `ELSEWHERE`, in a later turn,
whether its verifier waits or not. While it resolves, its call id is open (step 2); a cancel ends
it, answered by nothing (section 10.2), as its connection closing does (section 9.10), each telling
its verifier; a transfer's opening gets no credit (section 12.3); and the call runs in the session
it resolved to, whatever befell its connection's meanwhile. A resolution that settles once its call
ended opens no session, moves no session's end, and is dropped.

A receiver that relays takes, on a request that names a destination, section 14.3's steps in their
order in place of steps 4 to 8, its credential resolving as the paragraph above says, and goes on as
section 14.2 says in place of step 9. Steps 1 to 3 hold for it as for any request, and it asks
nothing of steps 4 to 8 first: a requester it does not admit learns of its destinations only what
section 14.3 says.

9.3. An answer — a result or a failure — names its call by its call id alone: never its procedure,
never a destination. A call is answered once.

9.4. An answer MUST go out only while its call is open. Once its requester cancelled it, once its
connection closed, or once a new request opened its call id again, the answer MUST NOT go out: it
would settle a call it does not belong to.

9.5. A resolver that fails before it answers MUST still answer, with `PROCEDURE_FAILED`, so its
requester does not wait out its timeout. A resolver that throws as it is called fails as one whose
failure comes later: its failure is reported, and answered, in a later turn than that call, so
resolvers that fail are reported in the order their failures come. A payload its procedure cannot
read (section 17) is answered with `PAYLOAD_UNDECODABLE`, and one that reads and breaks its
procedure's rules (section 18) with `PAYLOAD_INVALID`, before the resolver sees either. A
procedure's own failure is an application failure, with a code from 1 to 65,535 of the procedure's
own numbering.

9.6. What does not read goes through one gate. A side MUST:

1. report a message whose prefix does not read, and answer nothing;
2. answer a request whose prefix reads, of the peer's parity, on a call id neither open nor held,
   with the failure that refused it, on that call id: a layout to come with `LAYOUT_UNSUPPORTED`, a
   request too large with `ENVELOPE_TOO_LARGE`, any other with `ENVELOPE_MALFORMED`;
3. end the call an answer of this layout is for, when that call waits, with the failure that refused
   the answer, and cancel it (section 10);
4. end the transfer a chunk of this layout is for, while its payload is not whole, with
   `CHUNK_INVALID`;
5. drop in silence an answer or a chunk of this layout on a call id it reserved, or a chunk on a
   call it abandoned;
6. report anything else, and answer nothing.

9.7. A result or a failure received is paired with the call waiting on its call id. With no call
waiting, a failure a client receives on the call id of a subscription it holds ends it
(section 11.7, item 2); on a call id reserved, it is late, and dropped in silence; otherwise it is
reported as `CALL_UNKNOWN`. A result that comes once a result in a transfer answered the call is
reported as `ENVELOPE_MALFORMED`.

9.8. A side that takes no notification reports one as `KIND_UNSUPPORTED`. A side that sends no
notification reports a credit that counts notifications the same way; a side that sends them drops
one for a subscription it does not hold in silence, since it crossed that subscription's end. A
credit of bytes for no transfer the side sends is dropped in silence too.

9.9. A requester waits for its answer as long as its call was given: 5 s by default, a duration
section 1.4 allows, or without end. While a payload or its result goes as a transfer, the transfer's
inactivity counts instead. Past it, the call ends, and is cancelled.

9.10. A connection that closes ends every call on it: each call waiting fails, and each call to
answer is ended as cancelled — its resolver told, or, while its credential resolves (section
9.2), its verifier, by the call's signal — and answered by nothing. Every resolver still running
on it whose call ended before is told by its call's signal as well, and the connection's counts
of section 9.2's step 3 end with it. What a verifier settles to then is dropped in silence
(section 10.2).

9.11. A server's transport MAY take only the procedures its application names, by their addresses —
a service id and a procedure id each (section 16.7) — so that a connection it draws reaches no
other, as an origin server that hides a resource answers 404
([RFC 9110 §15.5.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.4)). A service is known on
such a connection when its side registered a resolver of it whose address the transport takes; a
request that names no destination reaches only those resolvers, and any other is answered at step 5
of section 9.2 as one to no resolver: `SERVICE_UNKNOWN` for a service not known there,
`PROCEDURE_UNKNOWN` otherwise, with the detail that step gives, so that nothing of the answer tells
a procedure left out from one absent, nor a service whose every procedure is left out from one
absent. Such a request takes its place among the calls its connection has answered (step 3), and
nothing of it is read past its header: its credential is not resolved, its admission not asked, its
transfer given no credit, its payload not read, and the subscription it would open is not opened. A
transport given no list takes every procedure; one given an empty list takes none. A transport over
a broker MAY take its procedures per name it serves (section 15.16), each connection what the name
its OPEN reached takes (section 15.18). A request that names a destination is its relay's (section
14.3), whatever its connection's transport takes. Service 0 is on no list: its procedures are the
protocol's (section 16.3), and every transport takes them. What a transport takes is no access: it
grants none, withdraws no session, and each procedure it takes keeps its own admission (step 6).

9.12. A side MUST refuse, as a server's transport is built, an address outside section 16.2's
ranges or of service 0 (section 16.3) among the procedures it takes, as section 16.10 refuses a
declaration, and procedures given for a name a transport over a broker does not serve; an
address named twice is one.

## 10. Cancel and reservation

_Conversations: `spec/conversations.json`._

10.1. A requester that ends a call it opened before its answer came whole — its timeout passed, its
caller cancelled it, its answer unreadable, a transfer refused, a subscription it no longer wants —
MUST send a cancel on that call id, unless the transport never had its request. A cancel is the
prefix alone, and is never answered.

10.2. A side receiving a cancel on a call id of its own parity MUST report it as
`ENVELOPE_MALFORMED`. Otherwise it forgets the call, takes away what the call subscribed, then
tells the resolver, so nothing more goes out on that call id: a resolver whose turn had not come
is handed nothing (section 9.2, step 9), and one that runs on outlives its call (section 9.2,
step 3). A call whose credential still resolves (section 9.2) ends alike, at once: its verifier
is told by the call's signal and outlives the call until it settles, its call id is free again
for a request that opens a new call, and whatever its verifier settles to after — a session,
none, or a failure of its own — is dropped in silence: it opens no session, answers nothing, and
reports nothing. A cancel for no call has crossed its answer, and is dropped in silence.

10.3. A requester MUST reserve a call id in these cases: when it sends a cancel on it; when the last
chunk of a result that came as a transfer completes it; when a failure ends a call whose result was
coming as a transfer; and when a failure from its server ends a subscription it opened (section
11.7, item 2). The reservation lasts as long as the call was given, 5 s when it was given no time or
waited without end; once a result came in part as a transfer, at least as long as the transfer's
inactivity, while the other end keeps the call abandoned. A call id reserved twice is reserved until
the later end, and one whose timer the clock refuses until its connection closes. A requester's
draws skip a call id reserved, and an answer, a chunk or a notification on one is dropped in
silence.

10.4. The reservation is made in the same step as the cancel is sent, so no call drawn meanwhile
takes the call id; and before the caller hears that its call ended, so a call made again in its
place goes out behind the cancel.

## 11. Subscriptions and pacing

_Conversations: `spec/conversations.json`._

11.1. A subscription is the call of a request that opens one — SUBSCRIPTION set — left open once
answered. Its notifications travel on that call id, from the server to the client, and are never
answered.

11.2. A server subscribes the requester of a request that opens a subscription, to a procedure that
notifies, when it answers it successfully; its resolver MAY subscribe it before it answers. A
request that does not open one subscribes nothing, whatever its procedure; one that opens one to a
procedure that notifies nothing is answered, and subscribes nothing. A failure subscribes nothing,
and takes away what the call subscribed before it.

11.3. A connection holds one subscription per procedure and per session, its calls'
(section 13.1), and the first call of a session to take it keeps it: notifications travel on that
call's id, and that session bounds it (section 13.6). A connection's session and a call presenting
none count as one session for this, the connection's, so a connection whose calls present no
credential holds one subscription per procedure; calls whose credentials resolve to one identifier
are of one credential's session, whatever token each presented (section 13.10). A later request of
the same session that opens a subscription to the same procedure is answered, and holds nothing;
one of another session takes one of its own. Should the later request be answered while the first
call is still unanswered, it waits: if the first call then fails, is cancelled, or its answer does
not go out, the waiting call holds the subscription in its place, while its connection is open.

11.4. A server MAY send a notification before the answer of the call it travels on: a client binds
its subscription to the call id as it draws it, before the request goes out.

11.5. A call id a subscription holds is in use: a server MUST refuse a request on it (section 9.2,
step 2), and a client MUST NOT draw it.

11.6. The result of a request that opens a subscription, its procedure notifying or not, goes in
one envelope, whether its side sends transfers or not: one that would need a transfer
(section 12.1) is answered with `PROCEDURE_FAILED`, and reported as `PAYLOAD_TOO_LARGE`, as
section 12.1 answers a result its side cannot send, a failure, which subscribes nothing
(section 11.2).

11.7. A subscription ends:

1. by a cancel on its call id, from the client, which the server answers by nothing, and after
   which it sends nothing more on that call id;
2. by a failure on its call id, from the server — its queue past its bounds, its session ended, or
   a failure its application ends it with — after which the server sends nothing more on it, and
   the client reserves the call id (section 10.3);
3. with its connection, at both ends.

A client receiving a notification under no subscription reports it as `SUBSCRIPTION_UNKNOWN`; on a
call id it reserved, it drops it in silence.

11.8. A request that opens a subscription MAY ask for it paced, with PACED. The server then sends a
notification only while the count it sent on the subscription is below the count its client
credited. The request credits the first. Each CREDIT with PACED on the subscription's call id
carries the count the client credits so far: absolute, never taken back, the highest standing — a
lower one grants nothing.

11.9. Past its credit, a notification waits in its subscription's queue. The code that notifies MAY
give it a key, which never travels: one of the same key replaces the one waiting, in its place in
the queue; one with none is added last. A credit lets the queue go, in its order, as far as it
reaches.

11.10. A server bounds each queue — 64 notifications and 1 MiB by default; an application MAY set
others. A notification that takes a queue past its bounds ends its subscription with
`CAPACITY_EXCEEDED`: a failure on its call id once the subscription was answered; the answer of the
request itself while it is still unanswered.

11.11. A client SHOULD credit a notification once the callbacks of the one before it have settled.
With a window of _w_, it SHOULD credit as far as _w_ past the notifications settled, once that is
_w_ / 2 past its last credit, as a transfer's credit is renewed; the window opens once the answer
came.

## 12. Transfers

_Conversations: `spec/conversations.json`._
_Limits: `spec/limits.json`._

12.1. A payload whose envelope would pass `chunkBytes` goes as a transfer: a request's, or a
result's, a result's header counted with the 20 bytes of an announcement, whether it carries one or
not. A notification, a failure, and the result of a request that opens a subscription (section 11.6)
always go in one envelope. A side that sends no transfer fails a request whose payload would need
one with `PAYLOAD_TOO_LARGE`, before anything goes out, and answers such a result with
`PROCEDURE_FAILED`, reporting `PAYLOAD_TOO_LARGE`.

12.2. Both ends of a connection set their limits alike: nothing announces them. Section 5.1's
second step holds an envelope of any layout to the bound its kind gives, as its prefix names it: a
request and a result, whole or an opening, to `chunkBytes`, as section 12.1 has their sender send
them; any other envelope to `maximumEnvelopeBytes`. A request past its bound is refused as one too
large (section 9.6, item 2) before any step of section 9.2 holds it, its credential's resolution
among them, so nothing of it is held. A result past its bound ends its call as one too large
(section 9.6, item 3): no sender that keeps section 12.1 writes one. A chunk is held to
`chunkBytes` within its transfer, by section 12.6, item 1; one for no transfer under way is judged
as section 12.9's table says, whatever its size.

| Limit                       | By default  | Range                      | Bounds                                                                                                                                                                                                              |
| --------------------------- | ----------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maximumEnvelopeBytes`      | 16,778,240  | 64 to 1,073,741,823        | an envelope, as it comes in and as it goes out                                                                                                                                                                      |
| `chunkBytes`                | 1,048,576   | 64 to 1,073,741,823        | a request's and a result's envelope, whole or an opening; a chunk's, within its transfer; and the largest a payload goes whole in                                                                                   |
| `windowBytes`               | 4,194,304   | 128 to 2,147,483,647       | how far past what it received from the start a receiver lets its sender send: one transfer's share of its connection, so the envelopes beside it go between its chunks, the budget holding its total (section 12.4) |
| `maximumPayloadBytes`       | 16,777,216  | 1 to 1,073,741,823         | a payload, whole or as a transfer; a procedure's own limit narrows it                                                                                                                                               |
| `bufferedBytesBudget`       | 268,435,456 | 1 to 9,007,199,254,740,991 | the bytes a side reserves for the transfers it receives, together: each one's total, from its admission until its payload is whole or it ends (section 12.4)                                                        |
| `maximumTransfers`          | 4           | 0 to 2,147,483,647         | the transfers a connection receives at once, and twice as many with those whose resolvers outlive their calls (section 9.2, step 3); 0 takes none, and sends none                                                   |
| `maximumChunkRuns`          | 1,024       | 1 to 2,147,483,647         | the runs of bytes apart a transfer received holds before it is whole                                                                                                                                                |
| `transferInactivityTimeout` | 30 s        | section 1.4                | how long a transfer waits for its next chunk or credit; half of it, how long an opening waits for the budget (section 12.4)                                                                                         |
| `maximumDetailBytes`        | 1,024       | 0 to 16,777,215            | a failure's detail                                                                                                                                                                                                  |
| `maximumAnsweringCalls`     | 64          | 1 to 2,147,483,647         | the requests a connection's peer has it answer at once, and twice as many with the calls whose resolvers outlive them; the calls a requester has wait on it (sections 9.1, 9.2)                                     |

Each byte bound and count is a whole number in its range. A side MUST refuse an option outside
its range as the router is built, naming the limit, its range and the value. It checks the limits
in this order, each against its whole range: `bufferedBytesBudget`, `chunkBytes`,
`maximumAnsweringCalls`, `maximumChunkRuns`, `maximumDetailBytes`, `maximumEnvelopeBytes`,
`maximumPayloadBytes`, `maximumTransfers`, `windowBytes`. Then come the three rules below in their
order, then `transferInactivityTimeout` by section 1.4, then, on a side that takes or presents a
`JWT`, the floor below. It refuses the first that fails. A router MUST judge its limits so before
its credentials, its pacing and its intake. A server or a client that takes its router's limits
beside its transport's options in one call, over HTTP or a WebSocket, MUST judge its limits so as it
is built, then its message bound (section 15.3), then its transport's options. It MUST derive no
option of its transport from a limit before it has judged them. A payload, an envelope and a chunk
stay under 2³⁰ bytes, so a side holds each in one buffer, well under the 2 GiB protobuf allows a
message. A detail is read into a string and escaped into its error's message (section 7.7), so its
ceiling is lower. The budget is a sum of totals, up to section 1.2's 2⁵³ − 1.

They MUST hold together: a chunk within an envelope; a window of two chunks at least, so a sender
never waits for a credit it is owed; a payload within the budget. `transferInactivityTimeout` is one
section 1.4 allows, never without end, so a transfer's call id comes free. A side that takes or
presents a `JWT` — given its keys or a key set (section 13.9), or one to present by default — sets
`chunkBytes` and `maximumEnvelopeBytes` to 1,024 bytes at least besides, past the 1,021 that a
header of 1,020 bytes (section 4.3) and the byte of payload an opening carries (section 12.3) need.
Under 1,024 bytes, its limits do not hold together.

12.3. The opening is the request or the result itself, with the TRANSFER block: the payload's total
on 8 bytes, and its first bytes, one at least, as many as fill the envelope to `chunkBytes`, sent
without credit. A requester whose header, its TRANSFER block added, passes 1,020 bytes
(section 4.3) or leaves its opening no byte within `chunkBytes` fails its call before it goes, with
`PAYLOAD_TOO_LARGE`, as section 12.1 fails a payload its side sends no transfer of: a `JWT` of 997
bytes or more, 993 or more beside a destination, goes whole only. A side receiving an opening:

1. of a request, takes the steps of section 9.2 on it — its credential's resolution, its admission
   and the total it declares held to the procedure's limit included — before any credit goes: none
   goes until its resolution and its admission settle, a refusal answers the opening, and no chunk
   follows;
2. of a result, ends the call with `PAYLOAD_TOO_LARGE`, and cancels it, for a total past the
   call's limit;
3. refuses, in this order, a total of 0, and a total past what it takes, with `PAYLOAD_TOO_LARGE`;
   an opening past the transfers its connection receives at once, or past twice as many with those
   whose resolvers outlive their calls, with `CAPACITY_EXCEEDED`; an opening that carries no byte of
   its payload, or holds its whole total, which needed no transfer, or carries other than its sender
   places in it — `chunkBytes` less its header, a result's counted with the 20 bytes of an
   announcement in place of any it carries (section 12.1) — with `CHUNK_INVALID`. It admits any
   other to the budget as section 12.4 says.

12.4. A CREDIT without PACED, on the call id of a transfer, carries the end below which its sender
may send: absolute, so a credit repeated, late or out of order never grants too much. A credit
lower than one received grants nothing. The receiver grants as far as `windowBytes` past the bytes
it holds from the start, once that is half a window past its last credit — or reaches the total,
when less is left. It admits a transfer to `bufferedBytesBudget` by its total, which the transfer
holds from its admission until its payload is whole or it ends: at its opening, when no opening
waits and the budget left holds it; otherwise once every opening before it, on any connection, is
admitted or ended and the budget left holds it, the openings opened first admitted first. Until
then it waits, holding its place and its opening's bytes and none of the budget, and is granted
nothing. One still waiting once half of `transferInactivityTimeout` passed, in whole milliseconds
rounded down, is refused `CAPACITY_EXCEEDED`: a request's opening is answered with it, and a
result's ends its call with it, which is cancelled. No credit waits on the budget, so no transfer
waits on another's.

12.5. A CHUNK carries its offset on 8 bytes, and MORE on all but the last. A sender MUST send full
chunks only — `chunkBytes` less the chunk's own 16 bytes of header, exactly — and the last,
which reaches the total and is full at most; it waits for credit when a full one does not fit
under it. It MUST start each chunk where the payload's bytes in its opening end, or a whole number
of full chunks past that.

12.6. A side receiving a chunk of a transfer places it in any order, checked in this order:

1. its bytes within the total, one at least; MORE clear when it reaches the total, and only then;
   full when it does not, and full at most when it does, so no CHUNK's envelope passes
   `chunkBytes`: otherwise `CHUNK_INVALID`;
2. its bytes within the credit: otherwise `CREDIT_EXCEEDED`;
3. its bytes received already, whole: dropped in silence;
4. its bytes clear of every byte received, so each byte is held once, in whole chunks; then its
   offset where section 12.5 has its sender start a chunk, so every byte left can still come:
   otherwise `CHUNK_INVALID`;
5. the runs of bytes apart it leaves, `maximumChunkRuns` at most: otherwise `CHUNK_INVALID`.

Once every byte came, the payload goes on whole: a request's to its resolver, a result's to its
caller.

12.7. A transfer ends, before its payload is whole, by its requester with a cancel (section 10),
and by the side that answers with a failure on its call id:

- a chunk refused (section 12.6): the side receiving a request's payload answers with that failure;
  the requester receiving a result's ends the call with it, and cancels it;
- `TRANSFER_STALLED`: the side receiving a request's payload, or sending a result's, answers with it
  once nothing came — no chunk, no credit — for `transferInactivityTimeout`; the requester ends its
  call as timed out after as long, and cancels it; the side sending a result's transfer tells its
  stall to the resolver that answered as well.

A transport's refusal of an envelope of a result's transfer — its opening or a chunk, as it goes or
once the last chunk went — ends that transfer at the side sending it, which answers nothing more on
its call: nothing more of the transfer goes, the resolver that answered is told its answer did not
go (`debugging.md` 9.2). The first refusal to come is the one told; one after it is dropped in
silence. That resolver is told its answer went only once its transport took every envelope of the
transfer. A result's transfer cut short, by its stall, by such a refusal or by its clock's (section
12.8), fails that resolver's answer, and what is reported is that resolver's failure (section 9.5):
one that catches it has been told, and nothing is reported. A requester the payload does not reach
whole ends its call as the stall above has it.

12.8. While a payload or its result goes as a transfer, the transfer's inactivity governs the call:
each chunk placed and each credit that grants sets it going again. The call's own timeout counts the
wait for its answer, afresh once the last chunk of its request went. An opening that waits for the
budget is held by its wait alone (section 12.4): a credit of its call's request does not put off its
end, and one whose timer the clock refuses does not end it. Its admission's credit sets its
inactivity going. A timer the clock refuses leaves the one before it running, and the refusal is
reported (section 9.0): at a chunk, at a credit, and as a result opens or is admitted while a timer
of its call runs. Where none runs before it, nothing would bound the transfer, which ends at once:
as it opens, or as the budget admits it. An opening whose wait for the budget the clock refuses ends
at once as well, whatever timer its call has, since it would hold back those behind it. A request
received is answered `PROCEDURE_FAILED`, and the refusal reported. A request sent fails its call
before any of it goes. A result ends its call with the clock's error at the side that meets the
refusal: the requester cancels the call, or the side that answers fails its resolver's answer and
tells the requester `PROCEDURE_FAILED`.

12.9. A call that received a transfer keeps its call id a while once it ends. The side that answered
holds it abandoned for `transferInactivityTimeout`, `maximumTransfers` per connection at most, the
oldest giving way, and until its connection closes when the clock refuses that timer; the requester
reserves it (section 10.3). What comes late is dropped in silence where it is known for late, and
reported elsewhere:

| Late           | On a call id reserved | On a call abandoned                                 | On none                                                           |
| -------------- | --------------------- | --------------------------------------------------- | ----------------------------------------------------------------- |
| `RESULT`       | dropped               | —                                                   | `CALL_UNKNOWN`                                                    |
| `FAILURE`      | dropped               | —                                                   | ending a subscription, taken; `CALL_UNKNOWN` otherwise            |
| `NOTIFICATION` | dropped               | —                                                   | `SUBSCRIPTION_UNKNOWN`                                            |
| `CHUNK`        | dropped               | dropped under its credit, `CREDIT_EXCEEDED` past it | `CALL_UNKNOWN`; `ENVELOPE_MALFORMED` on a call open without one   |
| `CREDIT`       | dropped               | dropped                                             | dropped: it may have crossed its transfer's or subscription's end |
| `CANCEL`       | —                     | dropped                                             | dropped: it may have crossed its answer                           |

12.10. A connection that closes ends every transfer on it, at both ends, admitted or waiting; what
they reserved of the budget admits the openings that wait for it, on any connection, as section
12.4 says.

12.11. A transfer of 20 MiB, `maximumPayloadBytes` at 20 MiB on both sides and the other limits by
default:

```text
A1 10 04 05  00 00 00 07  00 02 00 05  00 00 00 00 01 40 00 00 | <1,048,556 bytes>
   REQUEST, TRANSFER: a total of 20,971,520, its opening sent without credit
A1 15 00 04  00 00 00 07  00 00 00 00 00 4F FF EC
   CREDIT up to 5,242,860: what came, and a window of 4 MiB
A1 14 40 04  00 00 00 07  00 00 00 00 00 0F FF EC | <1,048,560 bytes>
   CHUNK, MORE, from 1,048,556
A1 14 00 04  00 00 00 07  00 00 00 00 01 3F FE BC | <324 bytes>
   the last CHUNK, from 20,971,196
```

## 13. Sessions

_Conversations: `spec/conversations.json`._

13.1. A session is what a call runs in, and comes in two kinds. A _connection's session_ belongs to
a server's connection: a request opens one — a procedure that checks credentials, say — and the
server keeps it with what it needs: its token, its data, and its timeouts, and announces it (section
13.3). A _credential's session_ is what a verifier makes of a credential a request presents, `JWT`
or `ELSEWHERE`: its identifier, its data and its end, never announced. A connection that
authenticates has for its session the one its access token resolves to, the connection's from then
on: announced under a token of its own, with an identifier, data and an end, and bounding what any
connection's session bounds (section 13.13). A call runs in the session its credential resolves to
(section 9.2, step 6), its _call's session_: a call presenting none, in its connection's session, in
none when the connection has none; one presenting `OPAQUE`, in its connection's session, whose token
it carries; one presenting `JWT` or `ELSEWHERE`, in a credential's, with its own credential's data.
Its admission reads that session, and its resolver receives it, never a bearer credential it came
with — what its transport carried, or a `JWT`'s token, of which its header says the scheme alone —
which its side verifies (sections 13.8, 13.11) and a relay forwards to leg B (section 14.2).

13.2. A connection's session's token is 16 bytes, drawn from a cryptographic source, never all
zero, and held by no other connection.

13.3. A server announces a connection's session on the next answer — a result or a failure — that
goes out after it changed, in its `CREDENTIAL` block: `OPAQUE`, its token, once it opened or was
drawn anew; `NONE` once it ended. The answer that gives an authentication its time left announces
its connection's session whether it changed or not (section 13.13, item 4): over HTTP an older
answer's `NONE` may come after it (section 15.5), and its client would then count a session whose
token it does not know. An answer announces no other scheme, and one that announces nothing carries
no `CREDENTIAL` block. An answer that did not go out announced nothing.

13.4. A client learns its connection's session from the answers, and presents it, `OPAQUE`, only on
a call that asks for it, never by default, unless it authenticates its connections (section 13.14):
that call is bound to the session the client knows, so a call made in a session that ended, or that
was opened anew under a new token, is refused rather than run in whatever session the connection
holds. A call that asks for its session, `OPAQUE`, while the client knows none fails before it goes,
with `SESSION_REQUIRED`, and withdraws nothing. A client MAY be given a credential to present by
default: a `JWT`, or an `ELSEWHERE` with what its transport carries beside each request (section
15.1), or, in its place and never beside it, a function that gives its access token (section 13.14).
Every call presents its default but one that gives its own, or none: a call may present none,
whatever the default. A default is withdrawn once a call that presented it is refused
`SESSION_REQUIRED`, whatever relays the refusal crossed: from then on, until its application gives
it a default again, or none, the client fails before it goes each call that would present it, with
`SESSION_REQUIRED`, and withdraws nothing, as it fails a call that asks for a session it does not
know; and it tells its application, by the credential's scheme alone. A call that presents its own
credential, or none, goes: a call that needs no identity presents none, given, and so does the call
that renews it. A refusal withdraws the default only while it is still the credential its call
presented, the same scheme and the same bytes: a default given other bytes since is kept, and one
set again to the same bytes is withdrawn with it; and a failure that ends a subscription its server
had answered (section 13.6) withdraws nothing, even one that comes before that answer (section
15.9), since a session the application ended leaves a credential that may still hold. A client
receiving a command resolves its credential as a server does (section 9.2, step 6), the session it
learned standing for its connection's.

A call presents none, `NONE`, `OPAQUE`, a `JWT` with its token, or an `ELSEWHERE` with what its
transport is to carry beside it. Any other — an `ELSEWHERE` that gives nothing to carry, a `JWT`
with no token, a scheme to come — is the application's fault, refused before the call starts and
not counted (`debugging.md` 9.3), and no failure: nothing was asked of its transport.

1. A client fails a call before it goes, and a server a command alike, with
   `DESTINATION_UNREACHABLE`, as a relay refuses a call its leg B cannot carry (section 14.3):
   nothing was tried, and its credential stays. It does so for a call that presents `ELSEWHERE` over
   a transport that cannot carry the credential it presents — a WebSocket whose upgrade carried
   other bytes, or none (section 15.2), a Web Worker, whose messages carry an envelope alone, a
   server's over HTTP, over a WebSocket, in memory or over a broker (sections 15.9, 15.2, 15.13,
   15.22) — and for one that presents a `JWT` or an `ELSEWHERE` over a transport that leaves the
   machine in the clear, since a bearer credential crosses only TLS off the machine
   ([RFC 6750 §5.3](https://www.rfc-editor.org/rfc/rfc6750#section-5.3)), but where a dialer the
   client does not own sends a `localhost` name elsewhere (item 2). A transport is judged by what it
   is given, never by what a name resolves to. It is secure under TLS, its scheme `wss` or `https`;
   on the loopback: a client by the host it names in its URL — `localhost` or a name that ends in
   `.localhost`, compared in ASCII lower case, an IPv4 address in 127.0.0.0/8, or the IPv6 loopback,
   `[::1]` in a URL — as the
   [WHATWG URL Standard's host parser](https://url.spec.whatwg.org/#host-parsing) reads it, by which
   the W3C's Secure Contexts reads an origin, and as
   [Secure Contexts](https://www.w3.org/TR/secure-contexts/#is-origin-trustworthy) judges an origin
   potentially trustworthy, its condition that the user agent keep such a name on the loopback met
   by every dialer the client owns (item 2); a server by the address it listens on (section 15.12),
   in 127.0.0.0/8, `::1`, or `localhost`, both; or when it never leaves the machine, a Web Worker,
   an in-memory transport or a router called in process. A broker's transport is secure while its
   own leg and its peer's are (section 15.22). Every client reads a host alike, once, as that parser
   reads a special scheme's host whatever its URL's scheme, `mqtt` and `amqp` among them, and
   judges and connects the host it read, and names it so in its request's authority: `127.0.0.1.`
   and `127.1`, which the parser reads as 127.0.0.1, are on the loopback, connected to 127.0.0.1 and
   named so, and ask no resolver. Under TLS, over every dialer it owns (item 2), a client sends a
   domain it read without its final dot as its server name, and sends none for an IP address, as
   [RFC 6066 §3](https://www.rfc-editor.org/rfc/rfc6066#section-3) writes a `HostName`: the dot only
   marks the DNS root's empty label
   ([RFC 1034 §3.1](https://www.rfc-editor.org/rfc/rfc1034#section-3.1)). It checks its server's
   certificate against that name (section 15.39). It still dials and judges the host it read, and
   writes it as it read it in its request's authority, its `Host` or its `:authority`, `localhost.`
   with its dot, since each repeats the target URI's authority
   ([RFC 9112 §3.2](https://www.rfc-editor.org/rfc/rfc9112#section-3.2),
   [RFC 9113 §8.3.1](https://www.rfc-editor.org/rfc/rfc9113#section-8.3.1),
   [RFC 6455 §4.1](https://www.rfc-editor.org/rfc/rfc6455#section-4.1)). A dialer it does not own,
   a page's or its platform's proxy among them, names its server as its platform does
   ([`docs/support.md`](../docs/support.md), "Differences"). A
   transport client's host that holds a `:` and does not open with `[` is an IPv6 address, read in
   brackets as a URL writes one
   ([RFC 3986 §3.2.2](https://www.rfc-editor.org/rfc/rfc3986#section-3.2.2)); `localhost:80` is then
   no host. A transport client's path is written alike, once, as section 15.40 writes it. A client
   holds the host it read to a host name: an IPv6 address, or labels joined by `.`, an IPv4 address
   among them. Each label is 1 to 63 octets of letters, digits, `-` and `_`, with no `-` at either
   end, and the name is at most 253 octets, a final dot left out of the count. Letters, digits and
   `-` are [RFC 1123 §2.1](https://www.rfc-editor.org/rfc/rfc1123#section-2.1)'s; `_` and the
   lengths are [RFC 2181 §11](https://www.rfc-editor.org/rfc/rfc2181#section-11)'s. A label in
   `xn--` holds Punycode ([RFC 3492](https://www.rfc-editor.org/rfc/rfc3492)) that decodes to a
   label with no `-` at either end, and that parser reads the name so decoded back to the host read.
   This is the URL Standard's strict reading of a domain, with `_` taken and `-` checked at a
   label's ends alone. A server takes more (section 15.12): it answers peers other than Bead's
   clients, browsers among them, and judges a host by the names it serves. A host that parser fails
   on, one followed by a space among them, is refused before any socket opens, and so is one it
   reads outside a host name, `a!b.localhost`, `-a.localhost` or `xn--a.localhost`: by a broker
   adapter or a caller as it is built, by a transport client at its connect. The transport client
   refuses it before anything moves: its state, its security and the target a reconnection replays
   stay as they were. Nor is `localhost.` on the loopback, nor a name that ends in `.localhost.`,
   which it keeps as given. These two are Bead's departures from Secure Contexts, which takes both:
   every server refuses them, since it compares a host as it comes (section 15.12), and a client
   judges a name as a server compares it. Any other host leaves the machine in the
   clear. A server cannot tell what stands in front of it: its application MAY say so, and is then
   believed whatever the server listens on — TLS terminated before it, which makes it secure, or a
   proxy that serves the network in the clear, which leaves it in the clear.

2. A client connects a host it judges on the loopback to the loopback itself, through no proxy, its
   own or its platform's. It connects `localhost` and a name that ends in `.localhost` to
   `127.0.0.1` and `::1`, and asks no resolver.
   [draft-ietf-dnsop-let-localhost-be-localhost-02 §3](https://datatracker.ietf.org/doc/html/draft-ietf-dnsop-let-localhost-be-localhost-02#section-3)
   asks this of application software that makes a security decision on such a name (item 2). That
   draft has expired; its rules are the ones by which Secure Contexts conditions its
   trust in such a name. [RFC 6761 §6.3](https://www.rfc-editor.org/rfc/rfc6761#section-6.3) lets
   application software treat the name so (item 2). A client races the two addresses as
   [RFC 8305 §5](https://www.rfc-editor.org/rfc/rfc8305#section-5) races its attempts: `127.0.0.1`
   at once, then `::1` 250 ms later, or at once when the attempt before it fails, which is Bead's
   own; each attempt is kept until one connects, the first connected kept and the other closed. A
   connect given up ends every attempt. `127.0.0.1` goes first, since a server on its defaults
   listens there (section 15.12), where
   [RFC 6724 §2.1](https://www.rfc-editor.org/rfc/rfc6724#section-2.1)'s default policy puts `::1`
   first. Its request names the host as its URL serializes it, in its `Host` and in its TLS server
   name, whatever its scheme. A connect whose every attempt failed says that it went to the loopback
   and asked no resolver. No option points such a name elsewhere: a host off the machine is named by
   its own name or address.

   A client connects so over every dialer it owns. Over a dialer it does not own, it judges a
   `localhost` name by the name alone, as the draft's §5.1 allows only where the environment is
   known to keep such a name on the loopback. Such a dialer is one its application gives it, a page's, which its
   user agent connects, or its platform's own, which a side takes where it has not built one of its
   own ([`docs/support.md`](../docs/support.md), "Differences"). There, a resolver that sends a name
   under `.localhost` on to its DNS server, as glibc's and musl's do, a proxy, or a user agent that
   does not follow the draft's rules takes a credential judged secure wherever it answers, in the
   clear.

13.5. A credential that does not hold is refused at its resolution, whatever the procedure
requires (section 9.2, step 6): a call never runs outside the session it presented. A procedure
that requires a session tests the call's session, never the connection's: it refuses a call in none
that presented no credential with `SESSION_REQUIRED`, and one that presented a credential it does
not run in — a `JWT` or an `ELSEWHERE` a relay forwards without verifying (section 14.3) — with
`ACCESS_DENIED`, since `SESSION_REQUIRED` would have its requester withdraw a credential that may
hold (section 9.2, step 6). A call that presented a `JWT` is not in its connection's session,
whatever that session holds. `ACCESS_DENIED` says that the call is not allowed as it came: a
session holds and is not allowed, a credential came that the admission does not take, or the
admission takes the call only with a credential — a server's relay by default (section 14.3, step
1). A procedure that ends its connection's session ends it before it answers, so its own answer —
or the failure of section 13.6, should one go out first — announces the end.

13.6. A session that ends ends the subscriptions it bounds (section 11.3): a connection's session,
those of its connection that no credential's session bounds; a credential's session, those its
calls hold on each connection that keeps it, at its end, or by its identifier or its issuer
(section 13.10). Each is answered with a failure on its call id, `SESSION_REQUIRED`. A call still
unanswered keeps its own answer. Where that answer subscribes a call that runs in its connection's
session, ended since, `SESSION_REQUIRED` goes on its call id right behind it. The connection stays,
to open another session.

13.7. A connection's session has two inactivity timeouts: past its session timeout, the session
ends, and the connection stays; past its connection timeout, the connection is closed, and takes its
session. A credential's session has none, the one a connection authenticated among them: no message,
listen or silence moves its end, and it ends at its end, once the application ends it, or with its
connection. A connection without a session of its application's — none yet, one it authenticated, or
its session ended, whatever credentials its calls present — is closed once silent past the server's
own connection timeout, when it has one, counted from its session's end for one that had one. Each
of these timeouts may be without end, and is when neither the application nor its transport gives
one: an HTTP server gives its own connection timeout, 30 s (section 15.12). A message of its
connection starts every one anew, whatever session its call runs in; a session timeout counts
messages alone. Over HTTP, a listen held is not silence: while one is held, no connection timeout
runs, and silence counts anew from its end (section 15.9). Over a WebSocket and over a broker, a
peer that only hears is silent: it speaks now and then, or is given a connection timeout without
end. A connection that closes takes its sessions; a session opened for a connection already closed
ends at once. A timer of one of these timeouts that the server restarts and its clock refuses is
reported with the connection (section 9.0). Refused as a message comes, the connection stays, and a
timer that ran before it runs on. Refused a connection timeout's timer as it opens, or as its
session or its last listen ends, the connection is closed: nothing else would bound its silence.

13.8. A side verifies a `JWT` one way, as an access token of RFC 9068's profile in JWS Compact
Serialization (RFC 7515), as RFC 8725 recommends. The application gives its keys, each a JWK (RFC 7517) with its issuer and its one algorithm, `ES256` or `HS256` (RFC 8725 §3.1), and its audiences,
one or several; a relay that verifies holds a token it forwards to the set of its destinations'
audiences instead (section 14.3). Keys or a key set given with no audience are the application's
fault, refused as the side is built, whatever its relay does: a request to the side itself, naming
no destination, would hold its token to no audience, and refuse it. The side reads the wall clock,
_W_, a whole number of milliseconds since the epoch, once, as the token's signature has verified
(step 7), so a verification that waits is judged as it ends. It takes these steps in this order, and
the first that fails refuses the token for the reason it names:

1. `token`: the token is three parts apart by a period, each base64url without padding (RFC 4648
   §5) whose bits past its last byte are zero, and its header and its claims set are each a JSON
   object (RFC 8259) in UTF-8, without a byte order mark, naming each member once, by a name of
   well-formed Unicode, holding no number that rounds past the largest finite double and nested
   64 deep at most, the outermost at depth 1, as section 17.5's items 6 and 7 bound a payload;
2. `crit`: its header carries no `crit`. Its `jwk`, `jku`, `x5u` and `x5c` are never read
   (RFC 8725 §3.10): a token names no key of its own;
3. `typ`: its header's `typ` is `at+jwt` or `application/at+jwt`, as RFC 9068 §4 writes them, so a
   token of another kind from the same issuer, an ID token among them, is refused (RFC 8725 §3.12);
4. `kid`: its key is found among the keys alone: by its header's `kid`, the key of that `kid`, or,
   of several, the one whose issuer is its `iss`; without a `kid`, its `iss`'s key, when that issuer
   has one key. Keys of one issuer whose thumbprints are equal (RFC 7638) — their `crv`, `kty`, `x`
   and `y` for an `EC` key, their `k` and `kty` for an `oct` one, octet for octet — are one key, the
   first of them in the order this step searches, which step 6 reads alone. So a key set that
   answers again a key the application gave refuses none of the tokens that name that key by its
   `kid`, nor one without a `kid` when it answers no other key of that issuer. A `kid` that names
   none is refused, never tried against the others, and so is one that leaves keys of two materials;
5. `alg`: its header's `alg` is its key's algorithm, so `none`, an algorithm no key takes, and an
   `HS256` token met by a public key are refused;
6. `key`: its key's JWK serves: its `alg`, when present, is its algorithm, its `use`, when present,
   is `sig`, and its `key_ops`, when present, include `verify` (RFC 7517 §4.2 to §4.4);
7. `signature`: its signature verifies over its first two parts as they came: an `ES256` one is 64
   bytes, _R_ then _S_ (RFC 7518 §3.4), never DER; an `HS256` one is 32 bytes, compared in constant
   time;
8. `iss`: its `iss` is its key's issuer, octet for octet (RFC 8725 §3.8);
9. `exp`: its `exp` is a JSON number, _X_ = ⌈`exp` × 1000⌉ and _X_ + 60,000 are each from
   −(2⁵³ − 1) to 2⁵³ − 1 (section 1.2), and _W_ < _X_ + 60,000 (RFC 7519 §4.1.4);
10. `nbf`: its `nbf`, when present, is a JSON number, _N_ = ⌈`nbf` × 1000⌉ is from −(2⁵³ − 1) to
    2⁵³ − 1, and _W_ ≥ _N_ − 60,000 (RFC 7519 §4.1.5);
11. `aud`: its `aud` is a string, or an array of strings, that names one of the audiences (RFC 7519
    §4.1.3);
12. `sid`: its `sid`, when present, is a string;
13. `sub`: without a `sid`, its `sub` is a string.

A string these steps read is of well-formed Unicode, which a JSON escape need not write: one that
holds a surrogate alone names nothing, so a `sid`, a `sub` or an `aud` that holds one is no string,
and an `aud` array holding one is no array of strings. A claim is read as section 17.6 reads a
number, and the 60 s is a leeway for clock skew, a constant on every side, never an option.
A token that holds gives its session: its identifier, `{ issuer, sid }`, its `iss` with its `sid`,
else `{ issuer, sub }`, its `iss` with its `sub`; its claims set; and its end, _E_ = _X_ + 60,000.
A key not shaped for its algorithm — an `ES256` one that is not `EC` on `P-256`, its `x` and `y` 32
bytes each, an `HS256` one that is not `oct`, its `k` 32 bytes at least (RFC 7518 §3.2) — is the
application's fault, never the token's: the verifier fails, and refuses nothing.

_Vectors: `jwtVerdicts`._

13.9. A side may be given a key set besides its keys, with the issuers it answers for, one at least,
and the most calls that wait for one issuer's deadline at once, `maximumWaitingCalls`, _M_: a whole
number from 1 to 2³¹ − 1, 64 when not given. A key set given with no issuer, or with an _M_ outside
those bounds, is the application's fault, refused as the side is built. Asked for one of its
issuers, with a signal, it answers that issuer's keys (RFC 7517 §5), each a JWK with its one
algorithm, and may wait. The side fetches nothing itself: the key set is the application's to fetch.
It asks the key set, holds the keys an answer gives, and has a call wait for them as follows:

1. The side asks it for no other issuer, compared octet for octet: a token whose `iss` it does not
   name is judged at once by the keys there are, asking nothing, so no peer has it asked for an
   issuer of the peer's choosing.
2. The side asks it once a minute at most for an issuer: an ask sets that issuer's deadline a minute
   past the reading at which it goes, on the side's monotonic reading (decision 0011), and its
   signal aborts as that deadline is reached. A deadline is reached once that reading is at it or
   past it, wherever the side reads that issuer's state — as a call of that issuer comes, as an
   answer comes, as the deadline's timer fires — whichever is first, and never as a call leaves its
   wait, which reads nothing of it: the timer, which may fire late, only makes sure it is reached
   when nothing else reads it.
3. An ask that fails — the key set throws or rejects, answers what is not keys shaped for their
   algorithms, or is unsettled as its deadline is reached, what it settles to at or past that
   deadline being dropped — fails the verifier of every call that waits on it (section 9.2, step
   6), as a key set that cannot be reached does. A deadline's timer that the side's clock refuses
   to arm (decision 0011) fails at once, as an ask that fails does, the ask it was armed for and
   every call that waits for that deadline, the clock's error its cause; an ask so refused never
   goes, nothing asked of the key set, and sets no deadline, so the next call of its issuer has an
   ask go at once.
4. The keys an answer gave are held for its issuer, beside the application's, in place of those its
   last answer gave, ten minutes from that answer on the monotonic reading: they serve while that
   reading is before the answer's plus 600,000 ms, and an ask that fails replaces none of them. The
   application's own keys are held for good. Section 13.8's step 4 finds a key among the
   application's keys, in the order given, then the held keys that serve, an issuer's in the order
   its answer gave them.
5. A token the keys that serve verify waits for nothing. One of an issuer the key set names, which
   they do not verify, waits for that issuer's keys while its key does not serve: while its `kid`
   names none of its issuer's keys that serve, whatever another issuer's key names, as a verifier
   asks again for a `kid` it does not know (OpenID Connect Core 1.0 §10.1.1); or, without a `kid`,
   while none of its issuer's keys serve — none given, none answered yet, or all past their ten
   minutes — as a `kid` that names none waits, so a side that starts asks for them. It waits on its
   issuer's ask under way, when one is; otherwise, before that issuer's deadline, for the deadline
   and the ask that goes then, shared by every call that waits — at a deadline no call waits for,
   none goes; otherwise, on an ask that goes at once. A call that comes at or past its issuer's
   deadline on the reading, before the deadline's timer fired, reaches the deadline as it comes: an
   ask still unsettled has failed then, and the ask the deadline lets go goes then, for the calls
   that waited for it and for the call that comes, when it waits. An ask went after a token came
   unless the token found it under way: the ask a token sets off as it comes — at once, or at a
   deadline its coming reaches — and the ask that goes at a deadline it waited for each went after
   it came. As an ask answers, each call that waits on it is judged again: one whose key now serves,
   or whose ask went after its token came, is verified against the keys that serve, so a `kid` that
   answer did not name is refused then, at section 13.8's step 4 or past it; any other waits on, for
   the deadline and the ask then, since an ask that went before its token came might not know its
   key.
6. At most _M_ calls wait for one issuer's deadline at once, each issuer's apart. A call that waits
   on an ask is not counted: the key set's own latency bounds its wait, and the ask's deadline. A
   call is counted as it starts to wait for the deadline, and as an answer moves it there from an
   ask that went before its token came, the calls that answer moves taken in the order they came to
   that ask: one that would wait past _M_ is refused `CAPACITY_EXCEEDED` then, in the turn it would
   have waited, and not reported (section 9.2, step 6). A call holds its place while it waits for
   the deadline: at the deadline, the calls that waited for it wait on the ask that goes then, and
   hold none there, and a call that leaves frees its own. A peer that sends tokens whose `kid` no
   key names holds no more than _M_ calls, and what they carry, for an issuer's deadline, and any
   more no longer than an ask takes to settle, a minute at most.
7. A call's own signal — its cancel, which its requester's timeout sends as well (section 9.9), or
   its connection closing (section 9.10) — ends its own wait, never the ask.

13.10. A credential's session ends at its end, on a timer that reads the wall clock again at each
step, on the clock its side runs on (decision 0011):

1. its end, _E_, is a whole number of milliseconds since the epoch: for a `JWT`, _X_ + 60,000, _X_
   its `exp` in milliseconds rounded up (section 13.8, RFC 7519 §4.1.4), since a skew moves an end
   as much as a start; for an `ELSEWHERE`, the end its verifier gives, rounded up to a
   millisecond, or none, for a session no timer ends;
2. the wall clock's reading, _W_, is a whole number of milliseconds since the epoch, a fraction
   dropped, so no fraction reaches a timer;
3. as its session comes to be kept, by a reading of its own apart from the one its verdict took, as
   a renewal moves _E_, and at its timer's due, the side reads _W_ again, never counting down, and
   takes _R_ = _E_ − _W_: at _R_ ≤ 0 the session ends in a turn of its own, past the answer that
   kept it, with no timer armed; otherwise it arms a timer of min(_R_, 2³¹ − 1) ms in place of the
   one before, so an end is never refused for its distance, and a wall clock set by hand takes
   effect at the next due. A timer the clock refuses is reported with the connection (section 9.0):
   a renewal leaves the session the end, the timer and, where its identifier names an issuer, the
   data it had, and a session left with no timer ends as at _R_ ≤ 0, as does one an authentication
   gives a sooner end (section 13.13);
4. an `ELSEWHERE` whose end _W_ has reached when its verification settles does not hold:
   `SESSION_REQUIRED` (section 13.11).

A side keeps a credential's session, per connection and identifier, only while it bounds a
subscription (section 11.3): its end, the later of those its calls resolved to, its data, and the
subscriptions it bounds. Two identifiers are one when their claims' names and their values are
equal, octet for octet: `{ issuer, sid }` or `{ issuer, sub }` for a `JWT` and for an access token,
`{ id }` for an `ELSEWHERE`'s verifier. One `sub` under two issuers names two sessions, and a token
names one identifier, whichever way it came. The session a connection authenticated is kept apart
from those its calls' credentials open, whatever their identifiers (section 13.13): no credential a
call presents moves its end or its data. A call whose credential resolves to the identifier of a
session its connection keeps moves that end to the later of the two, in whatever order resolutions
settle, and runs with it: a credential renewed keeps its subscriptions. A `JWT` a relay verified for
a destination (section 14.3, step 1), and whose `aud`
([RFC 7519 §4.1.3](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.3)) names none of this side's
audiences, moves nothing of a session kept, neither its end nor its data, and its call runs with its
own end. One whose `aud` names one moves its session as if it were presented to this side, and so
does an `ELSEWHERE`, which this side's own verifier took. A call whose credential resolves to a
session not kept runs with its own end, and keeps it once it subscribes. A session's data comes with
a credential presented in it, the one that opened it or one that resolves while it is kept. That of
a session whose identifier names an issuer is of the token, a `JWT` or an access token, whose end
the session keeps and, among tokens of one end, of the one whose request its connection took last.
That of a session an `id` names is what its verifier made of the credential whose request its
connection took last. Among them, the order their resolutions settle in counts for nothing. No data
is read past the end of the credential it came with: a session that outlasts that end is read with
no data until a call brings its own (section 13.11). A call runs with its own credential's data. The
application ends a credential's session by its identifier: that session ends on every connection
that keeps it, and the subscriptions it bounds with it, and nothing else. An identifier that names a
`sub` names every session of its issuer whose credential claims that `sub`, whatever its `sid`, as a
logout token with no `sid` ends every session of a user
([OpenID Connect Back-Channel Logout 1.0 §2.4](https://openid.net/specs/openid-connect-backchannel-1_0.html#LogoutToken));
one that names a `sid` names that session alone. It ends every credential's session of an issuer
alike, by that issuer, as when a key of that issuer's leaks: each session whose identifier's issuer
it is, octet for octet, whatever its `sid` or `sub`, on every connection that keeps one, and the
subscriptions they bound with them, and nothing else: an `id` names no issuer. Ending a session
refuses no credential, so a credential that still holds opens it anew — a call that resolved to it
before it ended, and subscribes as it is answered after, among them (section 13.6), and a token a
leaked key signed, while that key serves (section 13.8). A session opened anew ends with the
credential that opens it, whatever end was kept before it was ended or its last subscription went.
An application that withdraws what a token says before its end refuses that token first, by its own
admission or its verifier of access tokens, then ends the session: a client that authenticates its
connections would do so again with it, by itself (section 13.14). A session that ends — at its end,
by its identifier or its issuer, or with its connection — ends the subscriptions it bounds (section
13.6). A token under a subscription, its `exp` an hour past the reading that times its session, arms
3,660,000 ms; one 30 days past, 2,147,483,647 ms, then 444,576,353.

13.11. A side resolves an `ELSEWHERE` by its verifier, the application's: a side given none takes no
`ELSEWHERE` (section 9.2, step 6). It asks the verifier once per request that presents one and whose
transport carried a credential, with what that transport carried, whole (section 15.1), and the
call's signal, aborted once the call ends while it resolves (sections 9.10, 10.2). What the verifier
settles with is taken in a later turn. The verifier makes of the credential what the application
trusts — a session service asked whether a token holds, a broker's word for the client it
authenticated — and settles with a credential's session, or with none when the credential does not
hold. The session gives its `id`, a string, its identifier; its data, which the call carries; and
its end, in milliseconds since the epoch, or none for a session without one. The side holds that end
rounded up to a whole millisecond, _E_, and reads the wall clock, _W_, as the verifier settles: a
session whose end _W_ has reached, _W_ ≥ _E_, does not hold, `SESSION_REQUIRED`. A verifier that
throws or rejects fails, `PROCEDURE_FAILED`, reported, as does one that settles with a session whose `id` is no string, or whose end is not a number from −(2⁵³ − 1) to 2⁵³ − 1 (section
1.2): the application's fault, never the credential's.

A side MAY be given a verifier of access tokens, beside that one or alone. An `ELSEWHERE` whose
transport carried `Bearer`, compared in any ASCII case, spaces and a token of
[RFC 6750 §2.1](https://www.rfc-editor.org/rfc/rfc6750#section-2.1)'s `b64token` goes to it, given
the token alone; any other goes to the first, and does not hold where there is none. It settles with
the token's claims as its application read them, or with none when the token does not hold. A
verifier that throws failed: it says nothing of the token. The side reads four claims, named as
[RFC 9068 §2.2](https://www.rfc-editor.org/rfc/rfc9068#section-2.2) and
[RFC 7662 §2.2](https://www.rfc-editor.org/rfc/rfc7662#section-2.2) name them, as section 13.8 reads
a `JWT`'s, and the session's data is the claims, whole:

1. `iss`, a string, and `sid`, else `sub`, a string, are its identifier, as a `JWT`'s are;
2. `exp`, in seconds since the epoch, is its end, in milliseconds rounded up, taken as it is. A
   leeway a verifier's library allows decides whether the token holds, never its end: a verifier
   that wants a later end gives a later `exp`;
3. `aud`, where there is one, names one of the side's audiences, as section 13.8's step 11 has it. A
   token of another audience does not hold, since a service that takes one lets any other service
   its issuer serves act as the user
   ([RFC 9068 §4](https://www.rfc-editor.org/rfc/rfc9068#section-4)). Claims with no `aud`, as an
   introspection may give them, hold by the verifier's word;
4. an `iss` or an `exp` missing or of another type, an `exp` whose milliseconds pass 2⁵³ − 1
   (section 1.2), a `sid` of another type, neither a `sid` nor a `sub` that is a string, and an
   `aud` where the side was given no audience, are a verifier that failed. An issuer that states no
   end, which an introspection may leave out, is given one by the verifier: its `exp` is also how
   long a revocation goes unseen on a connection that authenticated once, and a verifier MAY give a
   sooner one than the token's own.

_Vectors: `accessTokenClaims`._

13.12. A server tells its application each call it refuses as its credential resolves or as it is
admitted (section 9.2, step 6; section 14.3, step 1) — a scheme it takes none of, a credential that
does not resolve, and an admission's refusal — as it answers the refusal: its stage, the code
answered, why, the credential's scheme, what was called, the connection, and the address and port of
the request as its transport handed them (section 15.1), none where it names none. Why is one word:
for a `JWT`, the step of section 13.8 that refused it; for an `OPAQUE`, `session`; for an
`ELSEWHERE`, `nothing-carried`, `verifier`, `audience` or `end`; for a request that authenticates,
`verifier`, `audience`, `end`, `identifier` or `session` (section 13.13), its credential scheme
none; for a scheme it takes none of, `scheme`; for an admission, the name of the admission this
specification gives that refused it (section 14.3), `no-before-route` for a relay that has none, and
nothing for the application's own. An admission of the application's that its procedure's
contract names is told by that name besides, apart from why. It never tells the credential, any part of it, a claim of a
token, or an admission's detail, as OWASP's ASVS has authentication and authorization failures
logged without their secrets
([ASVS 5.0 §16.3.1, §16.3.2](https://github.com/OWASP/ASVS/blob/v5.0.0/5.0/en/0x25-V16-Security-Logging-and-Error-Handling.md)).
A verifier or an admission that fails is reported (section 9.0); a call refused as it would wait for
its issuer's deadline is neither told nor reported; a call that resolves and is admitted is its
application's to log. A client's router tells none.

_Vectors: `credentialRefusals`._

13.13. A client authenticates its connection by `authenticate`, a procedure of the protocol's own
service (section 16.3): it hands its server an access token once, and the session that token
resolves to is its connection's from then on (section 13.1). Its request presents no credential. Its
payload is `Bearer`, a space and the token
([RFC 6750 §2.1](https://www.rfc-editor.org/rfc/rfc6750#section-2.1)), the value SASL's
`OAUTHBEARER` carries in a message of its own
([RFC 7628 §3.1](https://www.rfc-editor.org/rfc/rfc7628#section-3.1)), 65,535 bytes at most, and
goes as a transfer where its size needs one (section 12.1). Every transport carries it, since it is
a payload, and none writes it in a URL
([RFC 9700 §4.3.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.3.2)).

1. Its server gives the token to its verifier of access tokens, once (section 13.11), and never to
   its other verifier, whose credential its transport alone carries. A payload that is no such value
   is answered with `PAYLOAD_UNDECODABLE`, its detail `not a bearer token`; a token that does not
   hold, or whose end has come, with `SESSION_REQUIRED`, its detail `the credential does not hold`;
   a verifier that fails, with `PROCEDURE_FAILED`, and reported. A request refused, or cancelled
   before its answer, leaves its connection as it was.
2. A connection is authenticated as one person for as long as it lasts: one `iss` and one `sub`, the
   first that a token of its gave, which a later one that gives none leaves as it is. A token that
   gives no `sub`, or that comes while none was given, is held to the identifier of the one that
   counts. A token that resolves to another is refused with `ACCESS_DENIED`, its detail
   `the connection is authenticated as another`, whether the session holds still or has ended:
   another person takes another connection. A connection its application gave a session keeps it,
   and refuses the authentication with `ACCESS_DENIED`, its detail
   `the connection has a session its application gave it`.
3. One that resolves to the same person, under another `sid` or not, renews the session in place, as
   MQTT 5 re-authenticates a connection
   ([MQTT 5 §4.12.1](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901257)):
   the session keeps its token and its subscriptions, and has the identifier, the end and the data
   of the new one, sooner or later than its own. Among those whose resolutions settle in any order,
   the one whose request its connection took last counts, a request that comes as a transfer taken
   as its opening comes. Once the session ended, its timer come or not, what it held ends with it
   and one opens anew, under a token of its own.
4. It is answered with the milliseconds its session has left, on 4 bytes, the highest first: its end
   less the wall clock's reading as it is answered, 0 at least and 2³¹ − 1 at most. A time left, as
   OAuth's `expires_in` ([RFC 6749 §5.1](https://www.rfc-editor.org/rfc/rfc6749#section-5.1)), asks
   no agreement of the two sides' clocks. That answer announces the session, changed or not (section
   13.3).
5. The session ends at its end, read on the wall clock as each request comes; as its application
   ends it, by its identifier or its issuer (section 13.10); or with its connection. A connection
   whose session ended has none until it authenticates again: a call that presents its token is
   refused with `SESSION_REQUIRED`, and one that presents none runs in none. A subscription no
   call's own credential bounds is its connection's, whenever it was made (section 11.3): one made
   before the connection authenticated, or between two of its sessions, reads the session the
   connection holds as each notification goes, and ends with it. One whose call ran in a session
   that ended before its answer ends right behind that answer, another opened since or not (section
   13.6). Its server tells no event of that session. Its application neither sets nor deletes a
   session on a connection that authenticated, its session ended or not: that fails, and changes
   nothing.

13.14. A client given a function that gives its access token authenticates each connection it calls
on, a reconnection's among them. It never reads the token
([RFC 9068 §6](https://www.rfc-editor.org/rfc/rfc9068#section-6)), and no event, trace or report
carries it.

1. A call that gives no credential presents `OPAQUE`, its connection's session, so a call never runs
   in another than the one it was made in. One that gives its own, or none, presents what it gives,
   and waits for nothing. A notification's registration is such a call: it gives no credential, or
   none, and no other, since its subscription outlives any one call.
2. A call that would present a session the client does not hold waits for the authentication under
   way, or starts one, within its own timeout and its own signal, then goes, once. It counts among
   the calls that wait on its connection (section 9.1) from the turn it is made, and the
   authentication counts there only while no call waits for it, so that calls that wait never keep
   it from going. An authentication that fails fails the calls that wait for it with its own
   failure: none of them went. The connection stays, and the next call starts another. One answered
   `SERVICE_UNKNOWN` comes from a server that takes no access token (section 16.3): the calls that
   wait, and every later one on that connection that would, fail with that code, its detail
   `its server takes no access token`, and the function is asked no more there.
3. The first such call on a connection starts its authentication. A connect and a reconnection
   settle as their transport's do (section 15.15), waiting for none, and the function is not asked
   on a connection no call is made on. On a connection that is not open, a call fails as it does
   without the function, which is not asked, and so does one whose transport throws as it is asked
   where it stands.
4. The client counts the session's end on its own clock, from the moment its request left, so that
   its count ends before the server's. A `NONE` announced ends it at once, and so does its server's
   `SESSION_REQUIRED` to a call that presented the session the client still knows: that call ran
   nowhere (section 9.2, step 6), it is not sent again, and the next one authenticates. A machine
   that sleeps may stop the client's clock and not the server's: its first call after may be refused
   so.
5. It asks again 5 minutes before that end, or halfway to it where that is later. An ask that fails,
   or that gives the token in force, which is not sent again, is followed by another a minute later,
   or halfway to the end where that is sooner. No wait is under a second, and past the end none is
   timed. A failure is reported, and the connection stays until its session ends, whose calls then
   authenticate. A timer the clock refuses is reported, and arms no other.
6. It asks as section 15.2 has a client ask a credential's provider, outside its application's call,
   one ask at a time. An ask and its request have 10 seconds together, the function's signal then
   ended, as it is once its connection closes. The function runs to its end all the same, and no
   other ask starts before: a refresh token spent whose answer is dropped would cost the user their
   sign-in ([RFC 9700 §4.14.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.14.2)). It is told
   whether a token it kept will do. None will for a renewal, nor for a call's ask on a connection
   that authenticated before, or once its server refused the last; but a call's ask is told so once
   a minute at most until an authentication is taken, so that a token refused each time has its
   issuer asked for another once a minute, never once a call. A call's ask told so whose
   function throws, or outlasts its time, is not counted there: the next one is told so again.
7. A function that gives no token leaves the connection anonymous: its calls present none, and the
   function is asked again on the next connection.
8. A connection authenticated is let go of as one lost, its close unclean, as MQTT 5 closes one
   whose re-authentication fails, for a token refused as another's (section 13.13, item 2) and for a
   function that gives none any more: whoever calls next is not whom the connection speaks for. From
   that turn on no call goes on it.
9. Over a transport that leaves the machine in the clear, the function is not asked, and a call that
   would wait fails with `DESTINATION_UNREACHABLE`, since a bearer token crosses only TLS off the
   machine (section 13.4).

_Vectors: `authentications`, `authenticationAnswers`._

## 14. Relays

_Conversations: `spec/conversations.json`._

_Transports: `spec/transports.json`._

14.1. A server MAY relay. It registers destinations — each from 1 to 2³² − 1, given or drawn, never
0 — each with the audience it verifies, as a resource is named for a token
([RFC 8707](https://www.rfc-editor.org/rfc/rfc8707)), or with none, and a request whose
`DESTINATION` names one goes on to what stands behind it: a router it calls through, or a connection
of its own, asked by a request of the server's. Each destination answers the same procedures; the
requester picks one by its destination. A side with no destination registered relays nothing: it
answers a request that names any with `DESTINATION_UNKNOWN` (section 9.2). A destination stays
registered until its application takes it out, its connection closed or not, and registering one
that is registered is refused, unless the registration names the one it replaces, whose place it
takes at once, so that no request finds the destination unknown meanwhile. The application decides
who may register which destination, as its `beforeRoute` decides who may reach one (section 14.7):
the relay checks nobody.

14.2. The relay terminates each leg: leg A, from the requester, and leg B, to the destination, each
with its own call ids, limits and session. What crosses is the payload's bytes, undecoded, and the
answer; a payload that came as a transfer is whole at the relay before leg B's request goes, as a
transfer of its own when it needs one. Leg B's request names no destination, so a relay forms no
chain, and no loop can form. A relay forwards a bearer credential, and its destination verifies it:
leg B's request presents what leg A's does, by its credential scheme, as section 14.3 lets it.

| Leg A presents | The relay                                                                                                                                                                                            | Leg B presents                                                         |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| none, `OPAQUE` | refuses it by default; where its admission takes leg A's connection's session, resolves it to that session (section 14.3, step 1)                                                                    | none: it runs in leg B's session at the destination (section 14.7)     |
| `JWT`          | forwards it to a destination whose audience its `aud` names, read without verifying it unless it verifies                                                                                            | the same bytes                                                         |
| `ELSEWHERE`    | forwards it to a destination registered with an audience, over a leg B whose transport carries it, as section 13.4 judges a client's: an HTTP leg B, never a WebSocket whose upgrade carried another | `ELSEWHERE`, leg A's credential moved to leg B's transport, as it came |

A call that presents a credential never runs in leg B's session in place of its own. What leg A's
transport carried beside a call that presents anything but `ELSEWHERE` stays at the relay.

14.3. A relay takes these steps on a request that names a destination, in this order, on its
opening, before any of its payload crosses, in place of section 9.2's steps 4 to 8, its credential
resolving as section 9.2 says. One to service 0 goes no further than its relay, whatever destination
it names: it is answered with `SERVICE_UNKNOWN`, its detail `no service 0`, since a token forwarded
would authenticate leg B for every requester. Any other:

1. its credential, then its admission, `beforeRoute`, asked on its header, its destination
   included, before the destination is looked up, in this order, each refusal told as section
   13.12 says:
   1. a credential scheme the relay neither resolves nor forwards — one to come, or, when it
      verifies, one its side has no verifier for: `CREDENTIAL_UNSUPPORTED`, whose detail names the
      schemes it takes as section 9.2's does — `OPAQUE, JWT, ELSEWHERE` from a relay that takes
      them all;
   2. its credential: none and `OPAQUE` resolve to leg A's connection's session as section 9.2
      resolves them. An `OPAQUE` that does not hold, and an `ELSEWHERE` whose transport carried
      nothing, are answered with `SESSION_REQUIRED`, with the detail section 9.2 gives each. A
      `JWT`, and an `ELSEWHERE` its transport carried, the relay forwards, read from the header's
      credential scheme alone: they resolve to no session at the relay, in a later turn, as
      section 9.2 has a `JWT` and an `ELSEWHERE` resolve: a call presenting none that came after one
      may be taken first. With `verifies`, it verifies them besides, with its side's credentials, as
      section 9.2 does: a `JWT` as section 13.8 does, against the set of audiences its destinations
      were registered with. One that does not hold — a `JWT` that names none of those audiences,
      say — is answered with `SESSION_REQUIRED`, with the detail section 9.2 gives it; a verifier
      that fails, with `PROCEDURE_FAILED`, and reported; a `JWT` that would wait for its issuer's
      deadline past the calls the relay lets wait for it, with `CAPACITY_EXCEEDED`, not reported;
      one that holds resolves to its credential's session;
   3. `beforeRoute`, synchronous, on the call's session. A relay with no `beforeRoute` admits
      nobody: `ACCESS_DENIED`. A server's relay admits by default with `requireCredential`: a call
      whose header presents a `JWT`, or an `ELSEWHERE` its transport carried, read from its
      credential scheme alone unless the relay verifies, which the relay forwards for its
      destination to verify; any other — one that presents none or `OPAQUE`, in leg A's
      connection's session or in none — with `ACCESS_DENIED`, its detail
      `a relay admits by default only a credential it forwards`, since leg A's session opens
      nothing at the destination (section 14.7). `shareLegBSession` in its place admits besides a
      call in any session of leg A's connection's, whatever its destination, which then runs in leg
      B's session there, and refuses a call in none that presented none with `SESSION_REQUIRED`.
      `requireSession` tests the call's session (section 13.5), so it refuses every credential the
      relay forwards without verifying, with `ACCESS_DENIED`, as section 9.2 answers an admission's
      refusal of a call that presented a credential: the credential may hold, and this relay does
      not take it unverified.

   A requester not admitted learns only whether the relay has any destination (section 9.2, step 4),
   when it presents none or `OPAQUE`, or presents anything to a relay that verifies: a `JWT`, and an
   `ELSEWHERE` its transport carried, pass the default admission of a relay that does not verify on
   their scheme alone, and learn which destinations exist;

2. a destination not registered: `DESTINATION_UNKNOWN`;
3. a request that opens a subscription: `SUBSCRIPTION_UNSUPPORTED`, since a relay carries none;
4. a destination whose connection closed, or whose connection carries no request of the relay's:
   `DESTINATION_UNREACHABLE`;
5. a call its leg B cannot carry, its credential holding or not: a `JWT` to a destination whose
   audience its `aud` does not name — read as section 13.8's step 11 reads it, without verifying
   the token; with `verifies`, the `aud` verified at step 1 — or to a destination registered with
   none; an `ELSEWHERE` to a destination registered with no audience, or over a leg B whose
   transport cannot carry it (section 13.4): a WebSocket's, whose upgrade carried the relay's own
   credential or none, never leg A's; a `JWT` or an `ELSEWHERE` over a leg B that reaches off the
   machine in the clear, neither over TLS — `wss`, `https`, a broker's legs under TLS
   (section 15.22) — nor within the machine — the loopback, a Web Worker, an in-memory transport,
   a router called in process — since a bearer credential crosses only TLS off the machine
   ([RFC 6750 §5.3](https://www.rfc-editor.org/rfc/rfc6750#section-5.3)), which its sender holds:
   `DESTINATION_UNREACHABLE`, since nothing was tried;
6. a payload, or a transfer's total, past the smaller of the two legs' limits, leg B's header
   counted with its credential, call by call — a destination that takes no transfer takes what one
   of its envelopes holds behind that header: `PAYLOAD_TOO_LARGE`.

14.4. A destination on a connection of the relay's own dies with that connection: once it closed,
the destination is unreachable until it is registered anew, on another connection: no connection
takes a handle its transport gave before (section 15.1). One registered on a connection its side no
longer holds is unreachable from its registration, and nothing is forwarded to it. Each destination
its side lists says whether its connection closed. Leg B waits for its answer as long as its
destination says, and the relay's own timeout at most; by default, without end: the requester's own
timeout governs, end to end, by its cancel. A cancel on leg A, or leg A's connection gone, cancels
leg B, and leg A is answered nothing.

14.5. Leg A's answer follows leg B's:

| Leg B                                                                        | Leg A answers                                  |
| ---------------------------------------------------------------------------- | ---------------------------------------------- |
| a result                                                                     | that result                                    |
| a failure of the destination's                                               | that failure, one relay more                   |
| a limit of leg B's, a payload or a capacity, before its transport had it     | that refusal, the relay's own                  |
| any other error before, or the transport refusing the request                | `DESTINATION_UNREACHABLE`: nothing was tried   |
| any error once the transport had it: a limit, a timeout, the connection gone | `DESTINATION_LOST`: the procedure may have run |
| nothing: leg A ended first                                                   | nothing                                        |

An answer leg A cannot carry — a result past its limit — is answered with `PROCEDURE_FAILED`, why
it did not go out reported, as section 12.1 answers a result its side cannot send; one its
transport did not take goes nowhere again, and is reported (section 9.4).

14.6. A failure through a relay counts the relays it crossed, one more per relay, 255 at most
(section 7.5); its side is not known. The relay's own failures cross no relay, and name no address
behind it. A refusal of section 14.3's steps 4 and 5 names in its detail its destination and why
nothing was tried; why leg B failed once tried is the relay's to report, with leg A's connection.

14.7. A requester behind a relay that presents none or `OPAQUE`, and that the relay's
`beforeRoute` admits, shares its leg B: one session at the destination, one space of call ids, its
transfers' capacity. A server's relay admits none by default (section 14.3, step 1): sharing leg
B's session is its application's choice, written as a `beforeRoute` of its own, which sees the
procedure and the destination and is where each such requester's rights are checked — a
requester's session names the destinations it may reach — or as `shareLegBSession`, which checks
neither. Without such a check, a requester in any session of leg A's acts at every destination
with leg B's rights, as a deputy that lends its own authority
([CWE-441](https://cwe.mitre.org/data/definitions/441.html)). A requester that presents a `JWT`
or an `ELSEWHERE` shares leg B's call ids and its transfers' capacity alike, and runs at the
destination in the session its own credential resolves to there, which the destination verifies. A
relay's client that authenticates leg B does so for a call of its own alone, never for one it
forwards (section 13.14, items 1 and 3): until such a call, after a reconnection, and once that
session ended, a requester that shares leg B runs in no session at the destination.

## 15. Transports

_Transports: `spec/transports.json`._

15.1. A transport carries envelopes between two sides, each whole, and tells when a connection opens
and when it closes, and, over HTTP, when a listen is held and when it ends (section 13.7). On a
connection, it hands each envelope on once, in the order its side sent it — over a broker by the
sequence of its parcels (section 15.19) — unless its section says otherwise: HTTP keeps the outbox's
order for what the server sends of its own (section 15.9), and none between a client's exchanges, so
that a CANCEL may come before its REQUEST (section 15.5). A transport that keeps no order states
what may overtake, and one that may hand an envelope on twice states what a copy is, each with what
the side that receives it does of it. A server's transport names each connection it holds by a
handle, which its router, its sessions and its relays name the connection by, and what it reports
(`debugging.md` 4.1, 5.1). It draws the handle as it takes the connection, never from the peer's
address alone, which another connection may share
([RFC 9293 §3.4.1](https://www.rfc-editor.org/rfc/rfc9293#section-3.4.1)), and gives none twice: no
two connections it holds are one, and its bounds, its gauges and its stop reach each. A server's
transport takes a connection once its start settled, and stops when its application stops it: from
then on it takes nothing new (sections 15.2, 15.7) and it closes each connection it holds
(sections 15.3, 15.7). A stop that comes as it starts ends that start: the start fails, and what it
bound is let go before the stop settles. A handle is no secret, and carries none (section 15.4); its
form is its implementation's, written for a reader of a trace, and an application compares a handle
whole. A transport reads nothing of an envelope but what this section says; what it refuses of its
own is no envelope, and the router never sees it.
A transport sends an envelope as bytes: a text message given to it to send is refused before it
goes, as a misuse, its connection kept. A server's transport refuses it whichever connection it is
given for. A join (section 15.14) gives it to the transport that drew the connection, and lets go of
what is given for one none of them drew.
A side's transport calls each listener of its events (a connection opened, an envelope, a listen, a
close, a refusal, a reconnection) as section 9.0 says, and reports what one throws with the
connection it was told of.
Every `error` event a side tells — its transport's, its router's, its broker participant's, its
gateway's — calls each listener within a guard too: what one throws is dropped, reported nowhere,
since reporting it would tell the event that threw; the listeners after it are called all the same,
and the side goes on as if it returned, as an `error` listener's own exception fires no `error`
again in HTML's report of an exception
([WHATWG HTML §8.1.4.6](https://html.spec.whatwg.org/multipage/webappapis.html#report-an-exception)).
A listener's throw refuses no connection, fails no exchange and closes nothing. What a side's
transport reports on its `error`, a client's as a server's, is what it ends a connection for of its own — a protocol error on it; a message it fails
with 1009, or over HTTP an envelope past its `maximumBodyBytes`, an answer's or a batch's, and a
connection a server drops behind a bound, each naming the bound and its value (sections 15.3,
15.12); a batch that does not read, saying what of it does not (section 15.9); a Web Worker client's
worker that errs, an exception its script did not catch, which ends no worker, named by its message
and where its script threw it, its server told the close unclean; a broker connection lost to a gap,
a bound, a parcel that does not read or a parcel its adapter or its broker refused, naming it (a
client's, as section 15.21 says); a message a broker's participant takes that is no parcel, and an
OPEN to a server's name that does not read, which it drops and which end no connection; and a
parcel of no connection its broker refused, naming the refusal (sections 15.17, 15.19, 15.20, 15.21) — and what
a listener throws, as it throws: a connection's own once, as it ends, its close or its drop begun,
so that no listener's throw keeps it open, and before its close, which is then unclean. A drop
always ends its connection.
What a connection's socket throws as its transport drops it, or as it sends its close, or over HTTP
what the sender a client's application gives it fails with as it sends its `DELETE`, is that
connection's own error, reported as it ends unless it had one: the connection ends all the same, its
close unclean though its socket may never close, and what it held, its place among them (section
15.2), is given back before its close is told; the disconnect that asked for the close settles all
the same. What a socket throws
before a connection holds it is reported nowhere, but a client's upgrade's, which fails its connect,
its cause. A transport reports no peer that drops without its closing handshake, its TCP connection
ended or reset, nor, over a broker, a RESET, a GONE or its participant's link lost (section 15.21),
nor one its heartbeat drops, nor its own drop of a peer at its close timeout, but for what its socket
throws as it drops either, nor, over HTTP, a server gone, a refusal
of its own, an answer of another type, an exchange lost or a listen given up past its inactivity
timeout: each one's close tells it, unclean, but for a client's own `disconnect` left unanswered,
whose close is told as the `disconnect` asked, and for a server's peer that had closed first with
1000, whose close is told clean (section 15.3).
What its participant reports of its own, its reconnection ended and its link taken over among it
(section 15.21), a server's transport over a broker tells on its `error` too, with no connection.
A server's transport tells each refusal it judges of its own: a request it refuses as it arrives,
in section 15.6's order, or whose body it refuses as it comes, marked in `bead-refusal`. It never
tells the 404 that ends an exchange or a listen it had taken as their connection closes (section
15.7), which its close tells, nor what HTTP refuses of its own, unmarked. A refusal told carries its
status, its reason, the request's authority and its `Origin`, each as it came, the field's lines
joined by ", " ([RFC 9110 §5.3](https://www.rfc-editor.org/rfc/rfc9110#section-5.3)), or none, and
the client's address and port (section 15.12); nothing else of the request, so neither its target,
nor its connection's token, nor a credential. It names no connection: a refusal is a request's, and
a listener's throw is reported with none. A connection that closes ends what was under way on it
(sections 9.4, 9.10, 12.10, 13.7). A server's transport hands the router each envelope it took with
the address and port of what brought it — over HTTP its exchange's, read as section 15.12 reads it,
whichever socket or proxy brought its connect; over a WebSocket its connection's; over an in-memory
transport those its client gave as it connected (section 15.13); over a broker its peer
participant's id, proven as it opened, and no port (section 15.18); none over a Web Worker — which
an access refused names (section 13.12). A transport may carry a credential beside an envelope, both
ways: it hands the router what it carried with an envelope it took, and carries what the router
gives it with one it sends. An empty credential is none, and no field is written for it. That
credential is what a request presenting `ELSEWHERE` stands for
(section 9.2, step 6), and nothing else: a request that presents none, `OPAQUE` or a `JWT` resolves
as its header says, whatever its transport carried. Over HTTP, it is the `Authorization` field of a
request's `POST` (section 15.5), each request's own; over a WebSocket, the `Authorization` field of
an upgrade that carries no `Origin`, one for every envelope of the connection, toward its server
alone (section 15.2); over an in-memory transport, what its client hands with each request (section
15.13); over a broker, what its client's transport carries in the DATA beside a request (section
15.22). A transport says whether it carries the credential a call presents beside an envelope it
sends — a client's over HTTP, in memory or over a broker any field value, over a WebSocket the one
its upgrade carried, compared in constant time; a Web Worker's none, nor a server's toward its
client (sections 15.2, 15.9, 15.13, 15.22) — and whether it is secure — under TLS, on the loopback,
or never leaving the machine — so that a side fails before it goes a call whose credential it cannot
carry (section 13.4). A server's transport says, too, whether a connection of its takes a
procedure (section 9.11), which its router asks of each request that names no destination. No
failure's detail, event, trace or log carries that credential, nor a header's: only its credential
scheme.

### WebSocket

15.2. Each envelope is one binary message ([RFC 6455](https://www.rfc-editor.org/rfc/rfc6455)), and
each binary message one envelope. A text message is no envelope: its transport hands it on, and its
router reports it as `ENVELOPE_MALFORMED`, as section 9.0 reports an error, and answers nothing; it
counts as a message its router has not taken by the bytes it came as (section 15.12). No subprotocol
is required. A server selects none: its 101 names no `Sec-WebSocket-Protocol` and no
`Sec-WebSocket-Extensions`, whatever its upgrade offers
([RFC 6455 §4.2.2](https://www.rfc-editor.org/rfc/rfc6455#section-4.2.2)). A client offers the
subprotocols it is given, none otherwise. Each is a token
([RFC 9110 §5.6.2](https://www.rfc-editor.org/rfc/rfc9110#section-5.6.2)) and no two are equal
([RFC 6455 §4.1](https://www.rfc-editor.org/rfc/rfc6455#section-4.1)) in any ASCII case, a leveling
of what platforms can offer ([`docs/support.md`](../docs/support.md), "Leveled down"). A client
refuses any other list at its connect (section 15.15), in words that name nothing of it, since a
subprotocol may hold a credential. One that offered some fails an upgrade whose 101 does
not carry `Sec-WebSocket-Protocol` in exactly one field line, its value one it offered, compared
byte for byte ([WHATWG WebSockets §2.2](https://websockets.spec.whatwg.org/#websocket-opening-handshake);
[RFC 6455 §4.1](https://www.rfc-editor.org/rfc/rfc6455#section-4.1),
[§4.3](https://www.rfc-editor.org/rfc/rfc6455#section-4.3),
[§11.3.4](https://www.rfc-editor.org/rfc/rfc6455#section-11.3.4)); one that offered none fails a 101
that carries the field at all, an empty one included. A page's `WebSocket` judges the 101 as its
browser does, and a client over it fails besides a socket whose `protocol` is none it offered
([`docs/support.md`](../docs/support.md), "Differences"). A client offers no extension, and fails a
101 that names one it did not offer
([RFC 6455 §4.1](https://www.rfc-editor.org/rfc/rfc6455#section-4.1), item 5), but over the
[WHATWG WebSockets Standard](https://websockets.spec.whatwg.org/)'s `WebSocket`, a page's among
them, whose user agent offers and judges its own. Since a server selects none, a connection to one
is never compressed. A WebSocket upgrade that carries no `Origin` carries one credential, toward its
server alone: its `Authorization` field
([RFC 9110 §11.6.2](https://www.rfc-editor.org/rfc/rfc9110#section-11.6.2),
[RFC 6455 §10.5](https://www.rfc-editor.org/rfc/rfc6455#section-10.5)), as it came, whole — its
auth-scheme included — its surrounding whitespace removed, none when the field is empty or absent.
An upgrade that carries an `Origin` carries none, whatever its `Authorization`: it comes from a
page, whose browser writes its own authentication on it as it sends its cookies
([Fetch](https://fetch.spec.whatwg.org/#http-network-or-cache-fetch), credentials mode `include`),
so that a page of any origin the server takes would present its user's credential; a page presents a
`JWT`, or authenticates its connection (section 13.13). The server hands the credential to the
router beside every envelope of that connection, as an HTTP server hands a `POST`'s beside its
request (section 15.5): a request presenting `ELSEWHERE` stands for it, resolved once per request
(section 13.11), so a credential that no longer holds, or whose end has come, is refused on the
request that presents it, and the connection stays; a request that presents none, `OPAQUE` or a
`JWT` resolves as its header says (section 15.1). One connection carries one credential: a client
presents another by connecting again, or presents a `JWT`, which its envelope carries and a renewal
moves without a new connection (section 13.10). An HTTP connection carries a credential per `POST`,
so its connect's is read by no one (section 15.5); a WebSocket carries one per connection, so its
upgrade's is the one read. Nothing is carried toward a client: a server's command that presents
`ELSEWHERE` over a WebSocket fails before it goes, `DESTINATION_UNREACHABLE`. A client writes on
each upgrade the credential it is given for it, as given, and none otherwise. A client asks its
credential's provider outside its application's call that starts the connect, never within it. It
asks for one credential at a time of each source, a provider known by its reference: an attempt
whose source's earlier ask is unsettled waits for it, within its own time (section 15.15), then asks
anew, that earlier answer serving no later attempt; another source is asked at once; an ask that
never settles holds every later attempt that would ask its source, so a provider honours the signal
it is asked with; it fails that upgrade before it goes for one that is no field value, as section
15.5 says, and for one over a WebSocket that leaves the machine in the clear (section 13.4), its
upgrade being where it would cross. No server reads a credential from its target's query, which logs
keep ([RFC 6750 §2.3](https://www.rfc-editor.org/rfc/rfc6750#section-2.3)), from a cookie, which a
page's browser sends on its own, or from a subprotocol. A client writes no `Origin` on its upgrade:
a page's browser writes its own, which the server judges (step 7). A request at a WebSocket's
address is judged whatever its `Expect` holds, which is ignored: no 100 and no 417 is sent, whether
it asks an upgrade or not, since every answer there is given from its head
([RFC 9110 §10.1.1](https://www.rfc-editor.org/rfc/rfc9110#section-10.1.1)). A server judges a
request at its WebSocket's address in this order, and answers the first that applies:

1. What HTTP refuses of its own, a `Host` missing or repeated, a target in absolute-form it does not
   read, an authority that is no host, a target that holds an octet other than visible ASCII or a
   path whose percent-decoding holds NUL, a field that holds a control character, a field a side reads
   that holds an octet past US-ASCII, a `Content-Length` that frames no body, one whose number passes
   2⁶³ − 1 or one beside a `Transfer-Encoding`, or a `Transfer-Encoding` whose final coding is not
   `chunked`, that lists a coding before its `chunked` or anything after its first `chunked`, or one an
   HTTP/1.0 request carries (section 15.12), its HTTP server answers, unmarked.
2. A server takes an upgrade from the hosts an HTTP exchange is taken from (section 15.12): a
   request whose authority names a host it does not take, or none, is refused 403, its
   `bead-refusal` `host-refused`, whatever else it holds, since a page that rebinds its name to the
   server's address is its own origin by its authority, and `hosts` is what refuses it — under `*`,
   which takes it here, step 7 does, its origin none of the server's own (section 15.12).
3. A method other than `GET` or `HEAD`, compared as it came (section 15.6), is refused 405, its
   `Allow` naming both ([RFC 9110 §15.5.6](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.6)).
4. A request that asks no WebSocket is answered 426, `upgrade-required`, its `Upgrade` naming
   `websocket` ([RFC 9110 §15.5.22](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.22)): a
   `HEAD`, which cannot switch; an `HTTP/1.0` request, whose `Upgrade` is ignored; one whose
   `Upgrade` lists no `websocket`, or whose `Connection` lists no `upgrade`, each token compared in
   any ASCII case, across the field's lines
   ([RFC 9110 §7.8](https://www.rfc-editor.org/rfc/rfc9110#section-7.8)).
5. An upgrade whose `Sec-WebSocket-Version` comes in more than one field line is malformed; one of
   any other `Sec-WebSocket-Version` but 13, or of none, is answered 426, `version-refused`, its own
   `Sec-WebSocket-Version` naming 13
   ([RFC 6455 §4.2.2](https://www.rfc-editor.org/rfc/rfc6455#section-4.2.2)), before any field its
   version shapes.
6. An upgrade of version 13 is malformed, and refused 400, `malformed`, whose `Sec-WebSocket-Key` is
   not one field of 16 bytes in base64, whose `Sec-WebSocket-Protocol` is not a list of distinct
   tokens, that carries more than one `Authorization` field line, which is no list to combine
   ([RFC 9110 §5.3](https://www.rfc-editor.org/rfc/rfc9110#section-5.3)), or that has content, a
   `Content-Length` past 0 or a `Transfer-Encoding`: an upgrade is a `GET`
   ([RFC 6455 §4.2.1](https://www.rfc-editor.org/rfc/rfc6455#section-4.2.1)), whose content RFC 9110
   gives no meaning and which might lead a server to refuse it
   ([RFC 9110 §9.3.1](https://www.rfc-editor.org/rfc/rfc9110#section-9.3.1)).
7. An upgrade that carries an `Origin` neither its own nor among those it takes is then refused 403,
   `origin-refused`, so that the `Origin` it judges an upgrade by is the field it judges an exchange
   by; no same-origin policy guards an upgrade, and a page of any origin may ask for one
   ([RFC 6455 §10.2](https://www.rfc-editor.org/rfc/rfc6455#section-10.2)).
8. Past `maximumConnections` or `maximumConnectionsPerAddress` (section 15.12), the client's
   address read as section 15.12 reads it, before its start settled, or once its stop began, a
   server takes no upgrade: one it would take is refused 503, `busy`, its `Retry-After` 1
   ([RFC 9110 §15.6.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.4),
   [§10.2.3](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3)). An upgrade takes its place
   as it is judged, before its handshake completes, and holds it until its connection closes, so
   upgrades that cross take no more places than are left.

Each of these refusals but HTTP's own is marked as section 15.6 says, and told (section 15.1), with
`cache-control: no-store` and `x-content-type-options: nosniff`, its body empty, and closes its
connection; a 426 names `upgrade` in its `Connection`.

15.3. A side MUST take a message of `maximumEnvelopeBytes` at least; past its own message limit,
`maximumMessageBytes` — `maximumEnvelopeBytes` by default — it fails the connection with 1009
([RFC 6455 §7.1.7](https://www.rfc-editor.org/rfc/rfc6455#section-7.1.7),
[§7.4.1](https://www.rfc-editor.org/rfc/rfc6455#section-7.4.1),
[§10.4](https://www.rfc-editor.org/rfc/rfc6455#section-10.4)): it sends its close, ends its
writing where its platform lets it, and reads on, dropping what comes unparsed, the peer's close
among it, until the peer ends the connection or its close timeout passes, then ends it, its close
unclean whatever code the peer answers with; a side reports it, naming the bound and its value
(section 15.1). `maximumMessageBytes` is a whole number up to 1,073,741,823, section 12.2's largest
envelope: `maximumEnvelopeBytes` at least where its router's limits are given beside it, and 64 at
least, section 12.2's smallest envelope, on a transport built alone. A side MUST refuse one outside
that range as its transport is built, naming the bound, its range and the value, after its router's
limits (section 12.2). A side judges each frame at its head, where its platform lets it read heads:
a head that announces a length taking its message past `maximumMessageBytes`, a continuation's among
them, fails the connection with 1009 at its head, without waiting for its payload; the head of a
frame that takes its message past `maximumMessageFrames` — 16,384 by default, and never without
end — frames each counting, an empty one among them, fails it with 1008
([RFC 6455 §7.4.1](https://www.rfc-editor.org/rfc/rfc6455#section-7.4.1),
[§10.4](https://www.rfc-editor.org/rfc/rfc6455#section-10.4)); a head that breaks
[RFC 6455 §5.2](https://www.rfc-editor.org/rfc/rfc6455#section-5.2), §5.4 or §5.5 fails it
with 1002, but for a data frame's length not in its minimal form, which a side takes as every
platform's reader takes it. A control frame's length is read in its 7 bits alone, so one written in
a longer form fails with 1002 whatever its value (§5.2, §5.5). Each such verdict is drawn at the
byte that breaks its head: a 64-bit length's top bit at that length's first byte. Each closes the
connection and is reported as a 1009 is. What a read brings before the frame so judged is read as
it would be, and charged (section 15.12); nothing from that frame on is. A verdict drawn behind
what a read handed on takes effect once that is read, even while its router pauses the connection:
what the pause holds is dropped, as on any failure. A page's `WebSocket` fails a message as its
browser does. A text message that is not UTF-8 fails the connection with 1007
([RFC 6455 §8.1](https://www.rfc-editor.org/rfc/rfc6455#section-8.1),
[§7.4.1](https://www.rfc-editor.org/rfc/rfc6455#section-7.4.1)), and never reaches its router
(section 15.2); a page's `WebSocket` fails it as its browser does. A side's close timeout,
5 seconds by default, or never, bounds each closing handshake. It runs from the moment the side
begins its close, fails the connection, its 1009 among them, or reads its peer's close, whatever
still waits ahead of its own close frame. Once it passes, the side drops the connection, and what
still waits is lost. A server then tells the close unclean if it had not read its peer's, or if it
had failed the connection. One whose peer had closed with 1000 is told clean, this side's own close
gone or not. A client SHOULD hold a close timeout where its platform lets it: a page's `WebSocket`
bounds its close as its platform does. A side MUST answer each ping it reads before its peer's
close, its own close sent or not, with a pong of the ping's data
([RFC 6455 §5.5.2](https://www.rfc-editor.org/rfc/rfc6455#section-5.5.2)), behind the frame under way. Where
several wait, it MAY answer the latest alone (§5.5.3). A pong so owed goes even once the peer's
close is read. A ping behind that close gets none, nor does any once the side failed the connection
(§7.1.7). A page's `WebSocket` answers as its browser does. A side that reads its peer's close and
sent none sends its own, behind what its socket took
([RFC 6455 §5.5.1](https://www.rfc-editor.org/rfc/rfc6455#section-5.5.1)). A message its socket had not taken
by then may be lost.

A side MUST, where its platform can send a ping, ping a connection once nothing of it has been read
for `heartbeat`, 30 seconds by default, or never. A part of a frame as its platform reads it, a
control frame and an unsolicited pong each count. Its ping carries data of its own, never empty and
never an earlier ping's on that connection, and goes ahead of what the side holds unsent, behind the
message under way and what its socket holds. The pong that echoes that data
([RFC 6455 §5.5.3](https://www.rfc-editor.org/rfc/rfc6455#section-5.5.3)) alone answers the ping, and no
other ping goes before it comes. It is due within `heartbeat` of the ping, or of the last read after
the ping that brought any part of a message, a frame's head included, since a pong may wait behind
the messages its peer was sending. Once it is late, the side drops the connection, its close unclean
(section 15.1). The ping and the drop each come at their time or within a further `heartbeat`, as its
platform's timer runs.

So a peer gone without a word is dropped, as is one that, once pinged, sends nothing, or pongs of its
own and no echo. A peer that keeps sending within each `heartbeat`, unsolicited pongs among it, is
never pinged, and the heartbeat drops none that keeps sending messages so, pinged or not. A peer that
sends nothing while it takes longer than two heartbeats to read one message is dropped, since the ping
waits behind that message. A payload sent in chunks (section 12.1) lets the ping go between two. What
waits for a peer, and a frame it sends slowly, are held as section 15.12 says on a server, and are its
application's on a client. A connection its router pauses past about twice `heartbeat` is dropped by
its own heartbeat (section 15.12).

A side's heartbeat ends at the moment its close timeout runs from. That timeout bounds the connection
from then on, unless its platform ends it sooner ([`docs/support.md`](../docs/support.md),
"Differences"). Where it is never, nothing of the side's ends the connection any more. TCP ends it if
the peer went before it acknowledged what it was sent
([RFC 9293 §3.8.3](https://www.rfc-editor.org/rfc/rfc9293#section-3.8.3)). A peer that went later, or
that answers nothing while its system acknowledges, holds the connection and what waits on its end.
A page's `WebSocket` sends no ping: its browser answers the server's pings with their data, and the
server's heartbeat drops a page gone without a word. What waits for a
server's socket is held besides as section 15.12 says. What comes of a message is held on a server
as section 15.12 holds a message partway. A side that closes says 1000; a server that stops, 1001, to
each connection it holds, one whose opening handshake completes as its stop begins among them. A
close with 1000 is the clean one.

### HTTP

15.4. HTTP's exchanges keep no connection, so the transport draws one. A `POST /bead` with no body —
no `Transfer-Encoding`, and no `Content-Length` or one whose number is 0, its digits read as a number
([RFC 9110 §8.6](https://www.rfc-editor.org/rfc/rfc9110#section-8.6)) —,
of type `application/prs.bead` as every `POST /bead` is, and no token, connects: the server draws 16
bytes from a cryptographic source and answers 201, the token in
`bead-connection-token`, in base64url without padding. Each exchange after presents that token in
the same header, and a `DELETE /bead` ends the connection. The router, the sessions and the relays
see a connection, as over a socket. The connection's token names the connection and nothing else —
no session, no credential, which a call presents in its own header or its `POST`'s
`Authorization` (section 15.5) — and is written nowhere but in its header: no handle, no event, no
report carries it. Off the machine, the token crosses what its exchanges cross. Under TLS it is kept
as they are. In the clear, an on-path observer reads it as it reads the exchanges and the session
token they carry (section 13.3), as over a WebSocket in the clear. TLS off the machine is the
deployment's, and every bearer credential crosses only TLS off the machine (section 13.4).

15.5. Each `POST /bead` carries one envelope, of type `application/prs.bead`. The transport reads its
layout, kind and call id, in the prefix every layout keeps (section 2), and nothing else:

1. a REQUEST waits for its answer, which comes back in the body of a 200 — a FAILURE too, since a
   failure travels once, in its envelope;
2. any other envelope ends 204 once handed on: at once, unless its connection is paused (section
   15.12);
3. a REQUEST on the server's own parity is refused, 400; one on a call id already waiting, 409.

Exchanges keep no order between them, so a CANCEL may come before its REQUEST: the server buries
that call id for 5 seconds — what a requester reserves one for when its call was given no time
(section 10.3) — and ends the request that comes under it 204, never handed on.

A client writes the credential a request carries in the `Authorization` field of its `POST`
([RFC 9110 §11.6.2](https://www.rfc-editor.org/rfc/rfc9110#section-11.6.2)), as it is given, and
fails the send before it goes for one that is no field value
([RFC 9110 §5.5](https://www.rfc-editor.org/rfc/rfc9110#section-5.5)): anything but visible ASCII,
spaces and tabs, or a space or a tab first or last, which a field cannot keep. It writes no
`Origin`, on any exchange: a page's browser writes its own, which the server judges (section 15.12).
The server reads that field on a `POST` that carries a REQUEST, and no other exchange's: it hands
the router the field's value with the request, as it came, whole — its auth-scheme included — its
surrounding whitespace removed, and none when the field is empty or absent. Two calls of one
connection may so present two credentials, and a token is renewed without connecting again. A
`POST /bead` that presents a token with more than one `Authorization` field is refused, 400, before
its body is read: the field is no list to combine
([RFC 9110 §5.3](https://www.rfc-editor.org/rfc/rfc9110#section-5.3)). A connect's is read by no
one.

15.6. A refusal of the transport's own has an empty body, and is marked in `bead-refusal`. A client
rejects a send on a marked refusal: nothing was tried. An envelope that is no request, refused
`busy`, it sends again once the refusal's `Retry-After` passed
([RFC 6585 §4](https://www.rfc-editor.org/rfc/rfc6585#section-4),
[RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3)), since exchanges keep
no order (section 15.5); past `exchangeTimeout` from its first send, its exchange is lost (section
15.7). It names the status and the reason in what it fails with, its connect's and its upgrade's
among them, where its platform lets it read the response
([RFC 6455 §4.1](https://www.rfc-editor.org/rfc/rfc6455#section-4.1)); a page's WebSocket reads
none, the [WHATWG WebSockets Standard](https://websockets.spec.whatwg.org/) failing its connection
with no detail, and its server's tell (section 15.1) is then what says why. A client follows no
redirect, which [RFC 9110 §15.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.4) leaves to it:
a redirect — 301, 302, 303, 307 or 308, [Fetch](https://fetch.spec.whatwg.org/#redirect-status)'s
redirect statuses — is judged as any status that is not 2xx, its `bead-refusal` left unread, since
no refusal of the transport's own is one. Following it would carry the request, the connection's
token in its header and a send's envelope in its body, where its credential and its security were
not judged. A page reads no status of a redirect: its `fetch`, under Fetch's redirect mode
`manual`, gets an opaque redirect, of status 0, or a network error from another origin, whose
preflight a redirect fails; its WebSocket fails one with no detail
([WHATWG WebSockets Standard](https://websockets.spec.whatwg.org/)). A status that is not 2xx and
that nothing marks — a gateway's 502, a proxy's 404 — or a redirect, its mark unread, may come after
the request ran: the client counts the exchange lost.

| Status | `bead-refusal`                        | Says                                                                                                                                                                                                                                                                         |
| ------ | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    |                                       | the request is with the router; its answer is the body — or, to a listen, a batch                                                                                                                                                                                            |
| 201    |                                       | a connection drawn, its token in `bead-connection-token`                                                                                                                                                                                                                     |
| 204    |                                       | handed on, nothing to come back: a cancel, anything but a request, a request held off or cancelled before its head went; a `DELETE` done; a listen that brought nothing; a preflight from an origin the server lists (section 15.12)                                         |
| 400    | `malformed`                           | a connect with a body, no token or a malformed one, not an envelope, a request on the server's parity, two `Authorization` fields; a listen without `bead-after`, a count that is none, or a `bead-after` past what was sent; a WebSocket's upgrade malformed (section 15.2) |
| 403    | `host-refused`, `origin-refused`      | a host not among those the server takes, whatever the request at a WebSocket's address; an exchange, or a WebSocket's upgrade, from an origin neither the server's nor among those it takes                                                                                  |
| 404    | `path-unknown`, `connection-unknown`  | not the path; the connection is gone — closed, or its server not started or stopping                                                                                                                                                                                         |
| 405    | `method-refused`                      | neither `GET`, `POST` nor `DELETE`, compared as they came, which `Allow` names; at a WebSocket's address, neither `GET` nor `HEAD`, which `Allow` names                                                                                                                      |
| 408    | `too-slow`                            | a body that came slower than `minimumBodyBytesPerSecond` once `bodyGracePeriod` passed (section 15.12)                                                                                                                                                                       |
| 409    | `call-waiting`, `listen-undeclared`   | a request on a call id already waiting; a listen whose client did not say at connect it listens                                                                                                                                                                              |
| 413    | `too-large`                           | a body past the envelope's limit                                                                                                                                                                                                                                             |
| 415    | `type-refused`                        | not `application/prs.bead` in one field line, or encoded                                                                                                                                                                                                                     |
| 426    | `upgrade-required`, `version-refused` | at a WebSocket's address, a request that asks no WebSocket, `Upgrade: websocket`; an upgrade of a version but 13, or of none, `Sec-WebSocket-Version: 13` beside it                                                                                                          |
| 429    | `busy`                                | too many requests waiting on one connection, or exchanges under way; `Retry-After` 1                                                                                                                                                                                         |
| 503    | `busy`                                | too many connections — all, or one address's —, over HTTP or at a WebSocket's address; bytes of body being read; or a connect or a WebSocket's upgrade before the server's start settled or once its stop began; `Retry-After`                                               |

Every response on the path carries `cache-control: no-store`, `x-content-type-options: nosniff`
and `vary: Origin`, since which one a request gets turns on its `Origin`
([RFC 9110 §12.5.5](https://www.rfc-editor.org/rfc/rfc9110#section-12.5.5)), but what HTTP refuses
of its own (section 15.12), which carries none of them; every refusal of a WebSocket server's own
carries the first two.

A server judges a request at its path in this order, and answers the first that applies. What HTTP
refuses of its own, its HTTP server answers, unmarked (section 15.12), an `Expect` it answers 417
last; then a host the server does not take, 403; a path not its own, 404; an origin it does not
take, 403; a preflight from an origin
it lists, answered 204 (section 15.12); a method but `GET`, `POST` or `DELETE`, 405. A method is
compared as it came, a case-sensitive token
([RFC 9110 §9.1](https://www.rfc-editor.org/rfc/rfc9110#section-9.1)): `get` is no `GET`, and is
refused 405 as any method the path does not take, an extension method among them, its `Allow`
naming the three — never the 501 §9.1 suggests for a method a server does not recognize
([RFC 9110 §15.6.2](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.2)), since what a server
recognizes beyond the path's methods is its HTTP parser's, which no two platforms share, and
`Allow` tells a client what to send where 501 tells nothing; a WebSocket's address compares alike
(section 15.2, step 3). A `POST` that presents no token connects: no type, a type in more than one
field line or another than `application/prs.bead`, or a body encoded, 415; the connect's own 400;
then, before its start settled, once its stop began, or past `maximumConnections` or
`maximumConnectionsPerAddress`, 503. Any other request is judged by its token: none, or one of
another form, 400; before the server's start settled or once its stop began, the 404 marked
`connection-unknown`, the token not looked up; a token it does not hold, the same 404. A `DELETE`
then ends its connection. A listen is refused 409 when its client did not say
it listens, then 400 for a body or its counts (section 15.9). A `POST` is refused 415 for its type
or its encoding, then 400 for two `Authorization` fields, 413 for a length it declares past
`maximumBodyBytes`, and 429 past what its connection has under way, each before its body is read;
what its body brings is judged as it comes (section 15.5): past `maximumBodyBytes` 413, past the
budget 503, slower than its rate 408 (section 15.12).

15.7. A client's send settles on the head of its answer: a 2xx says the server had the envelope. A
server waits 40 ms from a request's hand-off for its answer: one that comes within them goes whole,
its head with it and its length in `content-length`
([RFC 9110 §8.6](https://www.rfc-editor.org/rfc/rfc9110#section-8.6)), as TCP holds back an
acknowledgement to ride with its data
([RFC 9293 §3.8.6.3](https://www.rfc-editor.org/rfc/rfc9293#section-3.8.6.3)); a request still
unanswered then gets its head, a 200 with no length, and its answer after it, chunked over HTTP/1.1
([RFC 9112 §7.1](https://www.rfc-editor.org/rfc/rfc9112#section-7.1)). A client reads either
([RFC 9112 §6.3](https://www.rfc-editor.org/rfc/rfc9112#section-6.3)). The exchange timeout counts
from the hand-off, those 40 ms within it. An exchange lost — a network that failed, an answer that
could not be written, a request unanswered past the exchange timeout, 5 minutes by default, or an
envelope still refused `busy` past it from its first send (section 15.6) — closes the connection at
both ends, as a socket that drops does;
the exchanges it handed on are cut, never answered. So does the 404 marked
`connection-unknown`. An answer that still waits for its client past its deadline (section 15.12) is
an answer that could not be written, and each other answer its connection still writes is lost with
it, at once. A request handed on is never refused: when its connection closes, its exchange gets its
200 head and is cut, and a cut that overtakes the head on its way leaves the exchange lost, which its
client counts so. A connection with no exchange under way for its inactivity timeout, 5 minutes by
default, closes.

A server that stops closes every connection it holds, as lost: what was under way on each learns it
is gone as this section says. Before its start settled, and once its stop began, it draws no
connection and holds none: a connect it would take is refused 503, `busy`, its `Retry-After` 1
([RFC 9110 §15.6.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.4),
[§10.2.3](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3)), and an exchange it would look up
by a well-formed token is answered the 404 marked `connection-unknown`, nothing of it handed on, in
section 15.6's order. A client MAY wait longer than its reconnection's delay (section 15.10), as a
`Retry-After` asks ([RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3)).

15.8. What the server sends of its own — a notification, a request of its own, a cancel, the failure
that ends a subscription — reaches a client that listens. The client says so at connect,
`bead-listen: ?1`, an Item of [RFC 9651](https://www.rfc-editor.org/rfc/rfc9651#section-3.3.6) whose
bare item is a Boolean, its parameters ignored
([§2.3](https://www.rfc-editor.org/rfc/rfc9651#section-2.3)), and the server's 201 says it back when
it takes the listen. It holds for the connection's life. To a client that does not listen, a request
that opens a subscription is refused, `SUBSCRIPTION_UNSUPPORTED`, a request of the server's fails
before it goes, and a relay passes it no request (section 14.3).

15.9. The server numbers each such envelope into the connection's outbox, from 1. A listen, a `GET`
of the connection's path, acknowledges every envelope up to its `bead-after`, which leave the
outbox, and brings back all that is left in a batch of type `application/prs.bead-batch`: each
envelope after its length on 4 bytes, big-endian, the number of the first in `bead-sequence`, the
others following one by one. With nothing left, the server holds the listen up to its `bead-wait`
milliseconds — 30 seconds at most by default — and ends it 204; a second listen takes the first's
place. A `bead-wait` the server reads is its peer's, not an application's (section 1.4).
`bead-after` and `bead-wait` are each an Item whose bare item is an Integer of
[RFC 9651 §3.3.1](https://www.rfc-editor.org/rfc/rfc9651#section-3.3.1), 0 or more, its parameters
ignored ([§2.3](https://www.rfc-editor.org/rfc/rfc9651#section-2.3)), and so is `bead-sequence`, 1
or more. A listen carries its `bead-after`; a `bead-wait` left out is 0. A listen without
`bead-after`, or with a count that does not parse
([§4.2](https://www.rfc-editor.org/rfc/rfc9651#section-4.2), its field lines combined, two among
them), or whose bare item is no Integer of 0 or more
([§2.2](https://www.rfc-editor.org/rfc/rfc9651#section-2.2)), is malformed. A listen's target is
read for its path alone, as every exchange's is, so a listen has the one URL every exchange of its
connection has, which a browser's CORS-preflight cache keys
([Fetch §4.9](https://fetch.spec.whatwg.org/#cors-preflight-cache)). A `bead-wait` of 0 answers at
once, and one past the server's bound is held to it. A client reads a batch as it comes, and hears
each envelope as it comes whole; what a listen lost carried past what was heard comes again to the
next, so nothing is lost and nothing heard twice. A failure that ends a subscription, in a batch,
may come before the result that answered its call, in a `POST`'s body: the client pairs the failure
with the call still waiting, which fails with it (section 9.7), and reports the result that follows
as `CALL_UNKNOWN`. It withdraws no default (section 13.4): a request's own answer comes in its
`POST`'s body alone (section 15.5), so a failure a batch brings for a call still waiting ends a
subscription its server had answered. An outbox past its bound — two envelopes' worth by default —
closes its connection, reported, its client having fallen behind. An envelope that would take its
outbox past that bound is one its transport had all the same, as a notification handed to it counts
as sent (`debugging.md` section 10.1): it is lost with the connection, and a relay whose request is
so lost answers leg A `DESTINATION_LOST` (section 14.5). A batch carries no credential beside its
envelopes, nor does an answer: a command of the server's that presents `ELSEWHERE` over HTTP fails
before it goes, `DESTINATION_UNREACHABLE`.

15.10. A client SHOULD listen from its connect on, asking a `wait` under the server's bound, and
listen again at once once a listen ends. A listen lost is listened again from where it was: at once,
then after 1, 2, 4 seconds and on to 30, each wait drawn between half of it and all of it. Its
inactivity timeout, `inactivityTimeout` (section 15.12), runs from its first loss, on a timer of the
client's, never on a reading of its wall clock: when it ends, it ends the wait under way, and the
listen after it is the last — lost too, the client counts the connection lost. A listen heard ends
the count.

15.11. HTTP carries no transfer: a request's body is in before its answer goes, so no credit could
come back. An HTTP server or client sets `maximumTransfers` to 0, `chunkBytes` to
`maximumEnvelopeBytes` and `windowBytes` to twice it, so a payload is what one envelope holds. Built
as one, it refuses limits that give `maximumTransfers` other than 0, as limits that do not hold
together are refused (section 12.2),
then a `maximumEnvelopeBytes` outside its range (section 12.2), before any other limit and before it
sets the chunk and the window from it. It replaces a `chunkBytes` or a `windowBytes` given: those
ask for nothing HTTP drops, since every payload they let go whole still goes whole.

15.12. A server bounds what its clients hold, and times what is under way, by these names; a client
bounds what it reads, an answer or an envelope a batch brings, by `maximumBodyBytes`, its default
alike, and times its own inactivity by `inactivityTimeout` (section 15.10) and how long it sends
again an envelope refused `busy` by `exchangeTimeout` (sections 15.6, 15.7), each its default and
whether it may be without end alike; and each end of a connection, on every transport, paces its
reads by `maximumUntakenEnvelopes` and `maximumUntakenBytes`:

| Bound                          | By default                                                                                                                                    | Bounds                                                                                                                                          | Transports                         |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `maximumConnections`           | 10,000                                                                                                                                        | the connections a server holds, all of them                                                                                                     | HTTP, WebSocket, broker            |
| `maximumConnectionsPerAddress` | 64                                                                                                                                            | the connections one address holds, over a broker one participant's id                                                                           | HTTP, WebSocket, broker            |
| `maximumWaitingExchanges`      | `maximumAnsweringCalls`                                                                                                                       | the requests waiting on one connection; the exchanges under way on it, twice that                                                               | HTTP                               |
| `bodyBytesBudget`              | 268,435,456                                                                                                                                   | the bytes of body a server reads at once, across its exchanges                                                                                  | HTTP                               |
| `maximumBodyBytes`             | `maximumEnvelopeBytes`                                                                                                                        | a body                                                                                                                                          | HTTP                               |
| `maximumOutboxBytes`           | twice `maximumEnvelopeBytes`                                                                                                                  | what one connection's outbox holds                                                                                                              | HTTP                               |
| `maximumWait`                  | 30 s                                                                                                                                          | the longest a server holds a listen                                                                                                             | HTTP                               |
| `exchangeTimeout`              | 5 min                                                                                                                                         | how long an exchange a server handed on waits for its answer, and how long a client sends again an envelope refused `busy`, from its first send | HTTP                               |
| `inactivityTimeout`            | 5 min                                                                                                                                         | how long a connection with no exchange under way stays                                                                                          | HTTP                               |
| `connectionInactivityTimeout`  | 30 s                                                                                                                                          | the server's own connection timeout (section 13.7)                                                                                              | HTTP                               |
| `minimumSendBytesPerSecond`    | 240                                                                                                                                           | the slowest a socket may take what waits for it, once its grace passed; 0 holds none                                                            | HTTP, WebSocket                    |
| `sendGracePeriod`              | 5 s                                                                                                                                           | the least time an envelope is given to be taken                                                                                                 | HTTP, WebSocket                    |
| `maximumUnsentBytes`           | 2 × `maximumAnsweringCalls` × `chunkBytes` + `maximumTransfers` × `windowBytes` + twice `maximumEnvelopeBytes`, at most 2⁵³ − 1 (section 1.2) | what waits for a WebSocket's socket, or for a broker at both ends                                                                               | WebSocket, broker                  |
| `headersTimeout`               | 30 s                                                                                                                                          | how long a TLS handshake or a request's head may take to come whole, and a socket may go from its open with no head                             | HTTP, WebSocket                    |
| `minimumBodyBytesPerSecond`    | 240                                                                                                                                           | the slowest a body may come, an envelope's parts over a broker, or a WebSocket's message, once its grace passed; above 0                        | HTTP, WebSocket, broker            |
| `bodyGracePeriod`              | 5 s                                                                                                                                           | how long a body comes, an envelope's parts over a broker, or a WebSocket's message, before its rate is held                                     | HTTP, WebSocket, broker            |
| `maximumUntakenEnvelopes`      | 64                                                                                                                                            | the envelopes one connection's transport handed its router that no turn of it took yet                                                          | HTTP, WebSocket, broker, in memory |
| `maximumUntakenBytes`          | 1,048,576                                                                                                                                     | their bytes                                                                                                                                     | HTTP, WebSocket, broker, in memory |
| `messageBytesBudget`           | 268,435,456                                                                                                                                   | the bytes a WebSocket server holds of messages partway, across its connections                                                                  | WebSocket                          |
| `keepAliveTimeout`             | `headersTimeout`                                                                                                                              | how long an HTTP socket may go past its last answer, and an HTTP/2 session with no answer under way, before its next head                       | HTTP                               |

`exchangeTimeout`, `inactivityTimeout` and `connectionInactivityTimeout` may be without end;
`maximumWait`, `sendGracePeriod`, `headersTimeout`, `keepAliveTimeout` and `bodyGracePeriod` are never
without end. A `keepAliveTimeout` not given is the `headersTimeout` its server holds, given or not.
A server refuses each bound out of its range as it is built. Which of two it names first is not
stated.

Past the first four it answers 429 or 503, as section 15.6's table says.

A server or a client built with its router takes its message bound, over a WebSocket, or its body
bound, over HTTP, over that router's limits; an HTTP server takes `maximumWaitingExchanges` and
`maximumOutboxBytes` over them too, and a WebSocket server `maximumUnsentBytes`. Its
`bodyBytesBudget` and `messageBytesBudget` keep their defaults. Where a bound's default names a
limit of section 12.2, a transport built alone, a broker participant's among them (section 15.23),
takes that limit's default whatever router is then built on it: `maximumMessageBytes`,
`maximumBodyBytes` and `maximumEnvelopePartsBytes` 16,778,240, `maximumWaitingExchanges` 64,
`maximumOutboxBytes` 33,556,480, and `maximumUnsentBytes` and `maximumHeldEnvelopeBytes`
184,551,424. An application that raises its router's limits SHOULD give its transport these bounds
over them, and SHOULD give a `bodyBytesBudget` or a `messageBytesBudget` at least as large as the
body or message bound it gives or its facade derives.

A server holds what waits to go out on each connection — what it handed its socket that the socket
has not yet taken: at a WebSocket's address, every envelope; over HTTP, an exchange's answer — to a
pace, and at a WebSocket's address to a bound besides. Each envelope handed moves the connection's
deadline to the later of now plus the longer of `sendGracePeriod` and the time its bytes take at
`minimumSendBytesPerSecond`, and the deadline before plus that time; a connection whose socket
still holds something past its deadline is dropped, as Kestrel holds a response to its
`MinResponseDataRate`. Over HTTP each answer has a deadline of its own, and is judged by its own
bytes: it waits until its socket took the last of them, whatever that socket takes after it, and one
that still waits past its deadline loses its exchange, and with it each other answer its connection
still writes (section 15.7). Over HTTP/2 it waits for its stream's window and its session's as it
waits for the socket
([RFC 9113 §5.2.1](https://www.rfc-editor.org/rfc/rfc9113#section-5.2.1)), and past its deadline the
stream of each answer lost is reset, `INTERNAL_ERROR`, its session kept with the streams of other
connections ([RFC 9113 §5.4.2](https://www.rfc-editor.org/rfc/rfc9113#section-5.4.2)). Where one
socket carries several answers, the time one waits behind another it was handed before, and which waits still, moves
its deadline by as much. An envelope that would take
what waits for a WebSocket's socket past `maximumUnsentBytes` drops it too. The server reports each
drop, naming the bound. A dropped WebSocket connection closes with no closing handshake, its close
unclean, since a peer that does not read would read no close frame waiting behind what it does not
read ([RFC 6455 §7.1.7](https://www.rfc-editor.org/rfc/rfc6455#section-7.1.7)). The envelope is one
its transport had, as an HTTP outbox's is (section 15.9): it is lost with the connection. These run
on the platform's clock, as the heartbeat does.

A side holds what waits to come in on each connection — each envelope its transport handed its
router that no turn of its router took yet — to `maximumUntakenEnvelopes` and
`maximumUntakenBytes`, its own, announced to no one; an application MAY set others, each 1 at
least. An envelope counts as it is handed, one within a telling among them, and is released once
a turn took it, and no sooner than the side could take another connection's. The envelope that
reaches a bound is taken; the side then pauses its connection, and its transport hands nothing
more of it: what it already received, it holds, in order, until the side resumes it, once each
count is at half its bound or below, as a pipe's writer pauses at one threshold and resumes at
another. A WebSocket reads no frame, but of a connection that closes, which it reads to its peer's
Close and drops what comes ([RFC 6455 §7.1.1](https://www.rfc-editor.org/rfc/rfc6455#section-7.1.1));
HTTP hands on no envelope, its exchanges waiting under the bounds above, and a client asks no
listen; a broker's participant holds what comes for that connection, its CLOSE behind it, to
`maximumHeldEnvelopeBytes` (section 15.23), and never pauses its link, which carries other
connections; an in-memory transport holds what its application sends, without bound. Only a turn
releases a count, and a turn awaits nothing — never what it starts, a resolver, a transfer, an
answer — so a paused connection resumes with nothing more of it read
([RFC 9113 §5.2.2](https://www.rfc-editor.org/rfc/rfc9113#section-5.2.2)). What the side does of
its own — a timer, a resolution, its dispose, a turn it defers — is no envelope handed, and waits
for no bound. A side that ends resumes each connection it paused. A pause is a reader that stops:
its peer loses the connection past its own bounds — a server's send pace and
`maximumUnsentBytes`, an outbox's bound (section 15.9), and, while nothing of it is read, the
heartbeat, its own as its peer's — as it loses any reader
that stops. So, beyond one read of its socket or one batch, no connection's envelope waits behind
more than these bounds of another's on a transport that hands many in one step, and a peer over a
socket is paced by its transport's own window
([RFC 9293 §3.8.6](https://www.rfc-editor.org/rfc/rfc9293#section-3.8.6)); over HTTP, a paused
connection's bodies hold `bodyBytesBudget` until handed on, as a slow body holds it. A request held
so, whose exchange an answer ends before its hand-on, is answered with it and never handed on.

A request whose head does not come whole within `headersTimeout` is answered 408, as HTTP answers
it, unmarked, its connection closed
([RFC 9110 §15.5.9](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.9)): its HTTP server writes
it before the transport reads anything of the request, so no refusal is told; it comes past its
time, and within 2 seconds of it, on the platform's clock.

A socket an HTTP server reads heads on — its transport's, a gateway's, a WebSocket's address before
its upgrade — waits for a head no longer than two times allow, and its server closes it past either
([RFC 9112 §9.5](https://www.rfc-editor.org/rfc/rfc9112#section-9.5)). `headersTimeout` runs from the
socket's open, under TLS from its handshake's end, to the first byte of its first head, and again in
full from each head's first byte to its end. `keepAliveTimeout` runs from the end of an answer to the
first byte of the next head: a head begun within it has its whole `headersTimeout`. An empty line
before a request line ([RFC 9112 §2.2](https://www.rfc-editor.org/rfc/rfc9112#section-2.2)) is no
byte of a head, and moves neither time. How each platform times a head begun behind the answer under
way is a row of [`docs/support.md`](../docs/support.md).

Over HTTP/2, `keepAliveTimeout` bounds a session with no answer under way, from its handshake's end
and again in full from the end of its last answer, until it reads a request's head whole. A PING
([RFC 9113 §6.7](https://www.rfc-editor.org/rfc/rfc9113#section-6.7)), a SETTINGS or a head begun and
not ended ([RFC 9113 §4.3](https://www.rfc-editor.org/rfc/rfc9113#section-4.3)) stops nothing, and a
session with an answer under way is kept. An answer dropped past its deadline, or lost with one, is no
longer under way, though its reset still waits for a socket that takes nothing. A platform that ends a
session for a head not ended, by its own time, is a row of
[`docs/support.md`](../docs/support.md).

Such a socket closes past its time, and within 2 seconds of it, on the platform's clock: over HTTP/1.1
without another response, or with HTTP's 408 where the socket sent no head since its open, as its
platform writes it; over HTTP/2 by a GOAWAY of `NO_ERROR` where its platform writes one
([RFC 9113 §6.8](https://www.rfc-editor.org/rfc/rfc9113#section-6.8)), its socket closed
within 2 seconds more, a GOAWAY written or not. A TLS handshake not done within `headersTimeout` is
closed without a word. A platform that answers a head, or closes such a socket, before its time or
later than 2 seconds past it is a row of [`docs/support.md`](../docs/support.md). The close of such a
socket closes no Bead connection. A request may cross that close, so an application SHOULD give a
`keepAliveTimeout` longer than its clients, or the proxy before it, keep an idle socket. A client of
Bead's keeps one 4 seconds, or, on a platform that follows a server's `Keep-Alive` field, 2 seconds
less than that field hints.

A body is held, on the server's clock, to come at `minimumBodyBytesPerSecond` once `bodyGracePeriod`
passed since its head: one that has brought _R_ bytes and none more by its head's reading plus
max(`bodyGracePeriod`, ⌈_R_ × 1,000 / `minimumBodyBytesPerSecond`⌉) milliseconds is refused 408,
`too-slow`. Over HTTP/1, a refusal of the server's own of a request that declares a body — a
`Content-Length` past 0, or a `Transfer-Encoding` — carries `connection: close`, whatever of its
body was read, and its server closes the connection in stages; a refusal of one that declares none
carries no `connection: close` of its own over HTTP/1.1, as
[RFC 9112 §9.5](https://www.rfc-editor.org/rfc/rfc9112#section-9.5) asks a server to sustain a
connection. An answer written before its request's body is whole carries `connection: close`, and
its server closes the connection in stages, its write side first, reading on and dropping what still
comes until its client closes or 2 seconds pass, so its client reads the answer before the close
([RFC 9112 §9.6](https://www.rfc-editor.org/rfc/rfc9112#section-9.6)). Nothing of such an exchange
is handed on, and the close of its socket closes no Bead connection. Over HTTP/2, an answer
written before its request's body ended ends its stream, which is then reset `NO_ERROR` so that
its client sends no more of it
([RFC 9113 §8.1](https://www.rfc-editor.org/rfc/rfc9113#section-8.1)), and its session is kept.
HTTP's own 417 is answered so, never reset `PROTOCOL_ERROR`. What HTTP refuses of its own
closes the connection. A chunk size a server cannot hold is refused as HTTP's own, 400 unmarked
([RFC 9112 §7.1](https://www.rfc-editor.org/rfc/rfc9112#section-7.1)), never answered 2xx (section
15.7); past 2⁶⁴ − 1, every server refuses it ([`docs/support.md`](../docs/support.md),
"Differences"). Over HTTP/1, a server answers the requests of one socket in the order they came
([RFC 9112 §9.3.2](https://www.rfc-editor.org/rfc/rfc9112#section-9.3.2)), and serves none received
behind an answer that closes it: none is judged, handed on or told
([RFC 9112 §9.6](https://www.rfc-editor.org/rfc/rfc9112#section-9.6)). Since an answer may close its
socket after its request was read whole — a drop past a bound, a failure unforeseen — a server
serves a request once the answers before it on that socket ended.

A WebSocket server holds each message partway, from the first byte of its first frame's head to
the last byte of its last frame. What it reads of it is charged to `messageBytesBudget` as it
comes: each byte of payload as it is read, a control frame's between its frames among them, and
each frame's head once whole, its bytes and 128 more; never what a head announces. A charge of _n_
decides as _n_ charges of one: one that would pass the budget casts off the connection whose
message holds the most, its own sum counting that one, then, among equal sums, the one whose
message began first; each fails with 1013
([IANA's WebSocket Close Code Number Registry](https://www.iana.org/assignments/websocket/websocket.xhtml#close-code-number)),
its charge released at once, its own connection only when it comes first. So a message whose
charge alone passes the budget casts off each holder that comes before it, then its own
connection. A head that draws a verdict is never whole and charges nothing, and what came before
it is charged first, so a cast-off at an earlier byte wins over that verdict. A message's charge is
released once it is whole, or once its connection fails, which charges nothing after. A paused
connection is charged what its read before the pause brought, and nothing it has not read. A
message that brought _R_ bytes of payload, and none more, by its first byte plus
max(`bodyGracePeriod`, ⌈_R_ × 1,000 / `minimumBodyBytesPerSecond`⌉) milliseconds fails its
connection with 1008 ([RFC 6455 §7.4.1](https://www.rfc-editor.org/rfc/rfc6455#section-7.4.1)),
on the server's clock, the time its router's pause holds its reads not counted. Each fails as
section 15.3 says, reported naming the bound and its value. What a side holds of a message may pass
its charge, up to twice it where a side's buffer grows by doubling, and by what its platform reads
below a pause, a bound of the platform's ([`docs/support.md`](../docs/support.md), "Differences").

Over HTTP/1, a server holds no more of a socket than a fixed bound of its own or its platform's of
what it read behind the answer under way and has not served, never what its memory allows, which
[`docs/support.md`](../docs/support.md), "Differences", names for each side, as
[RFC 9110 §17.5](https://www.rfc-editor.org/rfc/rfc9110#section-17.5) has a recipient limit what it
processes. Past it, it reads nothing more of that socket until what it holds falls to a threshold of
its own. It keeps the socket: each request a client pipelines is answered in its turn, however many
come in one write, the client paced meanwhile by its transport's window
([RFC 9293 §3.8.6](https://www.rfc-editor.org/rfc/rfc9293#section-3.8.6)), as a paused connection's
peer is. One side destroys a socket past a bound of what it holds across its sockets, and one
platform's HTTP resets a socket whose head it parsed in part past `headersTimeout`
(`docs/support.md`, "Differences"). A server learns its client went by the end of the socket it
reads, and, once it reads nothing more of the socket, by a write that fails: a listen's answer, held
no longer than `maximumWait`; a request's answer, held no longer than `exchangeTimeout`; a gateway
call's answer, held no longer than its `timeout` (section 9.2 of `transcoding.md`); or a stream's
heartbeat or event (section 8.7 of `transcoding.md`). It never learns it by a close it has not read.
An answer whose time is without end, on a socket its server reads nothing more of, so outlives a
client gone unseen.

A request names its authority by its target when the target is in absolute-form, the `Host`
beside it ignored ([RFC 9112 §3.2.2](https://www.rfc-editor.org/rfc/rfc9112#section-3.2.2)); over
HTTP/2, by its `:authority`, a `host` beside it ignored
([RFC 9113 §8.3.1](https://www.rfc-editor.org/rfc/rfc9113#section-8.3.1)); otherwise by its
`Host`. A request with none names no host. An authority is empty, or a host and an optional port,
of this grammar, a restriction of
[RFC 3986 §3.2.2](https://www.rfc-editor.org/rfc/rfc3986#section-3.2.2)
([RFC 5234](https://www.rfc-editor.org/rfc/rfc5234)):

```abnf
authority = [ host [ ":" port ] ]
host      = "[" IPv6address "]" / IPv4address / name
name      = 1*( unreserved / "!" / "$" / "&" / "'" / "(" / ")" )
port      = 1*DIGIT
```

`IPv6address`, `IPv4address` and `unreserved` are RFC 3986's, and `DIGIT` is RFC 5234's core rule
([Appendix B.1](https://www.rfc-editor.org/rfc/rfc5234#appendix-B.1)). An authority that is not of
it is no host. An authority that carries a userinfo is none, which
[RFC 9110 §4.2.4](https://www.rfc-editor.org/rfc/rfc9110#section-4.2.4) has a recipient treat as an
error. Nor is an empty name before a port, as in `:8080`: a recipient rejects an `http` or `https`
URI with an empty host as invalid
([RFC 9110 §4.2.1](https://www.rfc-editor.org/rfc/rfc9110#section-4.2.1),
[§4.2.2](https://www.rfc-editor.org/rfc/rfc9110#section-4.2.2)). Nor is a colon with no port. A
target in absolute-form is read when its scheme is `http` or `https`, in any case
([RFC 3986 §3.1](https://www.rfc-editor.org/rfc/rfc3986#section-3.1)), then `://` and an authority
that is not empty ([RFC 9110 §4.2.1](https://www.rfc-editor.org/rfc/rfc9110#section-4.2.1)). A
server answers 400, as HTTP does, an HTTP/1.1 request without a `Host`, and an HTTP/1.1 or HTTP/1.0
request with more than one `Host` field line, a target in absolute-form it does not read, or an
authority that is no host, before it reads anything else of it
([RFC 9112 §3.2](https://www.rfc-editor.org/rfc/rfc9112#section-3.2)): no refusal of the
transport's own, unmarked. The `Host` beside a target in absolute-form is judged as one field line
alone, which an HTTP/1.0 request may leave out. Over HTTP/2, it resets the stream of a request that
names no host, whatever its hosts, `*` among them, or whose authority is no host, `PROTOCOL_ERROR`,
no response written ([RFC 9113 §8.1.1](https://www.rfc-editor.org/rfc/rfc9113#section-8.1.1)). A
request with neither `:authority` nor `host` names no host
([RFC 9113 §8.3.1](https://www.rfc-editor.org/rfc/rfc9113#section-8.3.1)). Nor does one whose `host`
comes in more than one field line where no `:authority` comes: `Host` is one `uri-host` and an
optional port, which no list holds
([RFC 9110 §7.2](https://www.rfc-editor.org/rfc/rfc9110#section-7.2),
[§5.3](https://www.rfc-editor.org/rfc/rfc9110#section-5.3)). An empty authority is no host, in an
`:authority` or in a `host` where no `:authority` comes. It gives an `http` or `https` target URI an
empty host, which a recipient rejects as invalid
([RFC 9110 §4.2.1](https://www.rfc-editor.org/rfc/rfc9110#section-4.2.1),
[§4.2.2](https://www.rfc-editor.org/rfc/rfc9110#section-4.2.2)), and HTTP/2 has no configured
default to put in its place, which
[RFC 9112 §3.3](https://www.rfc-editor.org/rfc/rfc9112#section-3.3) gives HTTP/1.1 alone. One
platform's HTTP/2 hands on a request whose empty `:authority` comes beside a `host` as one with that
`host` alone, and its server judges it by that `host` (`docs/support.md`, "Differences"). A `host`
beside an `:authority` names no authority, whether it names another one or none, and its value is
judged as any field's, by the rule that follows. One platform's HTTP/2 resets the stream of a
request whose `host` beside its `:authority` is empty or comes in two lines, and drops one holding a
character outside its authority set; another's never shows that `host` to its server
(`docs/support.md`, "Differences"). A field value that holds
a control character other than HTAB, an octet from 0x00 to 0x1F or 0x7F, is answered alike, 400
unmarked over HTTP/1.1, with none of the fields every response on the path carries, as an HTTP
server writes its own before the transport reads the request, and its stream reset over HTTP/2,
before anything else of the request is judged:
[RFC 9110 §5.5](https://www.rfc-editor.org/rfc/rfc9110#section-5.5) calls it invalid. So is an octet
past US-ASCII in a field a side reads: `host`, `origin`, `authorization`, `connection`, `upgrade`,
`keep-alive`, `proxy-connection`, `content-length`, `transfer-encoding`, `te`, `expect`,
`content-type`, `content-encoding`, `accept`, `if-none-match`, `last-event-id`, `x-forwarded-for`,
`access-control-request-method`, `access-control-request-headers`, `sec-fetch-site`,
`sec-fetch-mode`, `sec-fetch-dest`, `sec-websocket-key`, `sec-websocket-version`,
`sec-websocket-protocol`, `sec-websocket-extensions`, and every field whose name starts with
`bead-`, the `readFields` of `spec/transports.json`. An origin is ASCII
([RFC 6454 §6.2](https://www.rfc-editor.org/rfc/rfc6454#section-6.2)), and a side compares each of
these as ASCII, so that no two sides read one value two ways. In any other field a side takes an
octet past US-ASCII, 0x80 to 0x9F among them, as opaque data
([RFC 9110 §5.5](https://www.rfc-editor.org/rfc/rfc9110#section-5.5)), and decides nothing of the
request by it. A trailer decides nothing of its request: an octet past US-ASCII is taken in any but
one that names how its body is framed, and over HTTP/1.1 one that holds a NUL is answered 400
unmarked (`docs/support.md`, "Differences", for what one platform's HTTP refuses of a trailer and
another's takes). A field value that starts or ends with a space or a tab is malformed too
([RFC 9113 §8.2.1](https://www.rfc-editor.org/rfc/rfc9113#section-8.2.1)): over HTTP/2 its stream
is reset `PROTOCOL_ERROR`, judged with the rest of this rule, before anything else of the request;
over HTTP/1.1 and at a WebSocket's address, the parser strips that whitespace first, no
part of the value ([RFC 9110 §5.5](https://www.rfc-editor.org/rfc/rfc9110#section-5.5)). A target
that holds an octet other than visible ASCII — a control character, HTAB among them, a space, DEL,
or an octet past US-ASCII — in its path or its query, in origin-form or absolute-form, is answered
alike, 400 unmarked over HTTP/1.1, with none of the fields every response on the path carries, and
its stream reset `PROTOCOL_ERROR` over HTTP/2, before anything else of the request is judged: a
target holds a URI's characters
([RFC 9112 §3.2](https://www.rfc-editor.org/rfc/rfc9112#section-3.2),
[RFC 9113 §8.3.1](https://www.rfc-editor.org/rfc/rfc9113#section-8.3.1)), which are visible ASCII
([RFC 3986 §2](https://www.rfc-editor.org/rfc/rfc3986#section-2)), and a request-line that holds
another is invalid, answered 400 rather than read on
([RFC 9112 §3](https://www.rfc-editor.org/rfc/rfc9112#section-3)), a bare CR in it among them
([RFC 9112 §2.2](https://www.rfc-editor.org/rfc/rfc9112#section-2.2)). So is a path whose
percent-decoding holds NUL, `%00`. What a target percent-encodes is otherwise no octet of it, and
is taken, `%01`, `%7F` and `%23` among them, and `%00` in a query. A `#` anywhere in a target, since
no form of a request-target carries a fragment
([RFC 9112 §3.2](https://www.rfc-editor.org/rfc/rfc9112#section-3.2)), and a visible character a
URI leaves out ([RFC 3986 §2](https://www.rfc-editor.org/rfc/rfc3986#section-2)) that a page's
browser always percent-encodes where it stands — `"`, `<` or `>` in a path or a query, `^`, `` ` ``,
`{` or `}` in a path, by the
[URL Standard](https://url.spec.whatwg.org/#path-percent-encode-set)'s path and query
percent-encode sets, which hold `#` too — make the request-line invalid, answered alike, 400
unmarked over HTTP/1.1, with none of the fields every response on the path carries, and its stream
reset `PROTOCOL_ERROR` over HTTP/2, before anything else of the request is judged
([RFC 9112 §3](https://www.rfc-editor.org/rfc/rfc9112#section-3)). The other visible characters a
URI leaves out, `\` and `|` in a path or a query, and `^`, `` ` ``, `{` and `}` in a query, are
taken as they came. A page's browser sends each of them unencoded in a query
([URL Standard](https://url.spec.whatwg.org/#query-percent-encode-set)). In a path no page sends
`\`, which the URL Standard reads as `/`, and a Chromium page sends `|` as `%7C`, as every Bead
client writes it (section 15.40). A server takes both as they came all the same.
At an HTTP transport's address, and for a request a gateway judges, `Expect` is read with its
lines joined, as any field is. One of OWS and commas alone holds no expectation, and the request
is judged as if it carried none
([RFC 9110 §5.6.1.2](https://www.rfc-editor.org/rfc/rfc9110#section-5.6.1.2)). Over HTTP/1.1
and HTTP/2, a request whose `Expect` is `100-continue` alone, in any case, is judged first by
every gate that comes before its body: a refusal one of them gives is answered with no 100
before it, and a request they admit is sent 100 as its body's first byte is awaited, unless it
declares no body ([RFC 9110 §10.1.1](https://www.rfc-editor.org/rfc/rfc9110#section-10.1.1)).
Over HTTP/2, a stream its HEADERS frame ended, or a `Content-Length` of 0, declares none. Any other
`Expect` over HTTP/1.1 or HTTP/2 is answered 417 as HTTP refuses of its own, the last of those
refusals, before its host
([RFC 9110 §15.5.18](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.18)); a client that reads
it repeats its request without the expectation. So is `100-continue` in a list or across two field
lines, repeated or beside an empty element, as `100-continue,` or two lines of it, which
[RFC 9110 §5.3](https://www.rfc-editor.org/rfc/rfc9110#section-5.3) and
[§5.6.1.2](https://www.rfc-editor.org/rfc/rfc9110#section-5.6.1.2) read as one `100-continue`
expectation, and which [§10.1.1](https://www.rfc-editor.org/rfc/rfc9110#section-10.1.1) lets a
server answer with a final status. Every side answers it 417, since not every platform's HTTP reads
`Expect` as a list (`docs/support.md`, "Leveled down"). An HTTP/1.0 request's `Expect` is ignored,
and no 1xx is sent to it ([RFC 9110 §15.2](https://www.rfc-editor.org/rfc/rfc9110#section-15.2)). At
a WebSocket's address, section 15.2 says what `Expect` does. Over HTTP/1, an empty authority, which
an empty `Host` carries, names an empty host, which
[RFC 9112 §3.3](https://www.rfc-editor.org/rfc/rfc9112#section-3.3) leaves a server to reject or to
take by its configuration; a name of invalid punycode is a host. It takes the hosts a request may
name besides those every server takes, `hosts`, and the origins an exchange may come from besides
its own, `origins`, none when not given. Its own is its request's authority under `http` or `https`,
when its host is one the server takes by name — one every server takes, or one `hosts` lists —
never by `*`: an `Origin` that is `http://` or `https://` followed by that authority, compared ASCII
case-insensitively, the field read as the serialized origin it carries
([RFC 6454 §6.2](https://www.rfc-editor.org/rfc/rfc6454#section-6.2)), never parsed as a URL; a
browser writes both from one URL alike. Any other `Origin` is none of its own, whatever host it
names: `null`, which a browser sends for an opaque origin — a sandboxed frame's, a `file:` or a
`data:` page's — and in place of one it withholds, after a cross-origin redirect or under a referrer
policy; and any other scheme, an extension's or a `blob:` URL's among them. A server never takes
`null`: it is what every page that has no origin of its own sends, a sandboxed frame of any site
among them, so no `origins` names it. A request without an `Origin` comes from no page, and is
taken.

A request's body is framed as HTTP frames it
([RFC 9112 §6.3](https://www.rfc-editor.org/rfc/rfc9112#section-6.3)). In a request without a
`Transfer-Encoding`, a `Content-Length` that frames no body is answered as HTTP answers it, 400
unmarked over HTTP/1.1 and at a WebSocket's address, with none of the fields every response on the
path carries, and its stream reset `PROTOCOL_ERROR` over HTTP/2, a stream error
([RFC 9113 §5.4.2](https://www.rfc-editor.org/rfc/rfc9113#section-5.4.2)), before anything else of
the request is judged. That is a `Content-Length` that is not digits alone
([RFC 9110 §8.6](https://www.rfc-editor.org/rfc/rfc9110#section-8.6)), an empty one among them, or
one that names two numbers, in one line or across its lines. So is one that names one number more
than once, `0, 0` or `0` in two lines, which RFC 9110 §8.6 lets a recipient either refuse or read as
that number: every side refuses it, since not every platform's HTTP can read it (`docs/support.md`,
"Leveled down"). A sign before its digits, `+0` or `-0`, is no digit: one platform's HTTP reads it
as the number it writes, and serves the request (`docs/support.md`, "Differences").

A request's `Content-Length` whose number passes 2⁶³ − 1, the largest signed 64-bit count, is
answered alike: 400 unmarked over HTTP/1.1 and at a WebSocket's address, with none of the fields
every response on the path carries, its connection closed once answered, and its stream reset
`PROTOCOL_ERROR` over HTTP/2. It is judged before anything else of the request, whether a
`Transfer-Encoding` comes beside it or not. Its number is its digits' decimal value, and its leading
zeros count for nothing ([RFC 9110 §8.6](https://www.rfc-editor.org/rfc/rfc9110#section-8.6)): 2⁶³ −
1 written in 23 digits is a length, and 2⁶³ so written is not. RFC 9110 §8.6 holds any such number
valid and has a recipient guard against its overflow, and
[§17.5](https://www.rfc-editor.org/rfc/rfc9110#section-17.5) lets a server reject content too large,
413 ([§15.5.14](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.14)). Every side answers it as
HTTP's own all the same, since not every platform's HTTP lets a server read such a request
(`docs/support.md`, "Leveled down"). Three platforms answer otherwise (`docs/support.md`,
"Differences"). One's HTTP/1.1 answers 2⁶⁴ − 2 and 2⁶⁴ − 1 with 431
([RFC 6585 §5](https://www.rfc-editor.org/rfc/rfc6585#section-5)). One's HTTP/2 ends the session
past 2⁶³ − 1, `GOAWAY` `PROTOCOL_ERROR`, as
[RFC 9113 §5.4.1](https://www.rfc-editor.org/rfc/rfc9113#section-5.4.1) lets an endpoint treat a
stream error. And one's HTTP/2 resets the stream of a `Content-Length` of more than 19 digits
whatever its number, so 2⁶³ − 1 so written is no length there.

A request that carries a `Content-Length` beside a `Transfer-Encoding`, in either order and whatever
its `Content-Length` holds, is answered alike, 400 unmarked over HTTP/1.1 and at a WebSocket's
address, before anything else of it is judged, and its connection closes once answered:
[RFC 9112 §6.3](https://www.rfc-editor.org/rfc/rfc9112#section-6.3) asks that such a message be
handled as an error, and [§6.1](https://www.rfc-editor.org/rfc/rfc9112#section-6.1) lets a server
refuse it and requires the close. So is a request whose `Transfer-Encoding` does not end in
`chunked`, a `Content-Length` beside it or none, which
[RFC 9112 §6.3](https://www.rfc-editor.org/rfc/rfc9112#section-6.3) item 4 makes HTTP's own refusal.
A coding's name is compared in any ASCII case
([RFC 9112 §7](https://www.rfc-editor.org/rfc/rfc9112#section-7)): `Chunked` and `CHUNKED` are
`chunked`, and `gzip, CHUNKED` lists a coding before its `chunked`. So is a request whose
`Transfer-Encoding` lists anything after its first `chunked`, in one line or across its lines.
Another `chunked` is one a sender never applies
([RFC 9112 §6.1](https://www.rfc-editor.org/rfc/rfc9112#section-6.1)), and a recipient cannot tell
whether a body that names it twice was coded twice. An empty element after it, which
[RFC 9110 §5.6.1.2](https://www.rfc-editor.org/rfc/rfc9110#section-5.6.1.2) has a recipient ignore,
is refused alike, since not every platform's HTTP takes it (`docs/support.md`, "Leveled down"). So
is a request whose `Transfer-Encoding` lists a coding before its `chunked`, `gzip, chunked` among
them, in one line or across its lines. A server decodes no transfer coding but `chunked`, and would
hand on a body still coded. An empty element before `chunked` is no coding, and is ignored
([RFC 9110 §5.6.1.2](https://www.rfc-editor.org/rfc/rfc9110#section-5.6.1.2)).
[RFC 9112 §6.1](https://www.rfc-editor.org/rfc/rfc9112#section-6.1) has a server answer a transfer
coding it does not understand 501. A 501 is heuristically cacheable
([RFC 9110 §15.6.2](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.2)), where a refusal of
HTTP's own carries no `cache-control`, and not every platform's HTTP lets a server see a
`Content-Length` beside such a field (`docs/support.md`, "Leveled down"). So every side refuses it
400, as it refuses a final coding other than `chunked`. So is an HTTP/1.0 request that carries a
`Transfer-Encoding`. [RFC 9112 §6.1](https://www.rfc-editor.org/rfc/rfc9112#section-6.1) has a
server treat its framing as faulty and close its connection, since its sender may have passed on a
chunked body it never decoded. Every side answers it 400 unmarked, as it refuses a final coding
other than `chunked`, and reads none of that body. One platform's HTTP/1.1 reads a `Content-Length`
beside a `Transfer-Encoding` by its `Transfer-Encoding` alone and closes, as §6.1 also allows
(`docs/support.md`, "Differences").

Over HTTP/2, a request that carries a connection-specific field is malformed
([RFC 9113 §8.2.2](https://www.rfc-editor.org/rfc/rfc9113#section-8.2.2)): a `connection`, a
`proxy-connection`, a `keep-alive`, a `transfer-encoding`, whether a `content-length` comes beside
it or not, or an `upgrade`, and a `te` whose value is not `trailers`. Its stream is reset
`PROTOCOL_ERROR`, a stream error
([RFC 9113 §8.1.1](https://www.rfc-editor.org/rfc/rfc9113#section-8.1.1)), before anything else of
the request is judged. One platform's HTTP/2 ends the session of a `connection` or of such a `te`
instead, `GOAWAY` `PROTOCOL_ERROR`, as
[§5.4.1](https://www.rfc-editor.org/rfc/rfc9113#section-5.4.1) lets an endpoint treat a stream error
(`docs/support.md`, "Differences"). A `te` is compared as it comes: `trailers` in lower case is the
one value taken. [RFC 9110 §10.1.4](https://www.rfc-editor.org/rfc/rfc9110#section-10.1.4) reads it
in any case, and not every platform's HTTP/2 does (`docs/support.md`, "Leveled down").

A request's field in more than one field line is read with its lines joined in their order by
`, `, as [RFC 9110 §5.3](https://www.rfc-editor.org/rfc/rfc9110#section-5.3) lets a recipient
combine them, so that two lines are judged as the one line a proxy may make of them. So are read an
`Origin`, on an exchange and on an upgrade alike (section 15.2, step 7), a `bead-connection-token`
and a `Content-Encoding`. An `Origin` so joined is no serialized origin, since a browser sends one
at most ([RFC 6454 §7.3](https://www.rfc-editor.org/rfc/rfc6454#section-7.3)): it is none of the
server's own, and none `origins` lists, refused 403 `origin-refused`. A token so joined is one of
another form, refused 400 `malformed`. `Content-Encoding` is a list
([RFC 9110 §8.4](https://www.rfc-editor.org/rfc/rfc9110#section-8.4)), and its empty elements are
ignored ([§5.6.1.2](https://www.rfc-editor.org/rfc/rfc9110#section-5.6.1.2)). A body is sent as it
is when the field is absent, lists nothing, an empty field among it, or lists `identity` once and
nothing else, in any case. It is encoded otherwise, `identity` twice among it. A field this document
reads by its lines is never joined: a `Content-Type`, a singleton field
([RFC 9110 §8.3](https://www.rfc-editor.org/rfc/rfc9110#section-8.3)), refused 415 `type-refused`
in more than one field line wherever a type is judged; an `Authorization`, refused in more than one
as section 15.5 says; a `Host`, as HTTP refuses it; and a `Sec-WebSocket-Version` and a
`Sec-WebSocket-Key`, which section 15.2 refuses in more than one (steps 5 and 6).

An HTTP server answers the CORS protocol
([Fetch Standard §3.3](https://fetch.spec.whatwg.org/#http-cors-protocol)) to the origins `origins`
names, and to no other. Once a request's origin is taken (section 15.6's order), every response it
writes to a request whose `Origin` `origins` names, whatever its status, carries
`access-control-allow-origin`, that `Origin` as it came, and `access-control-expose-headers: *`; a
refusal judged before the origin carries neither, since a browser reads no answer to a preflight
that is not ok ([Fetch §4.8](https://fetch.spec.whatwg.org/#cors-preflight-fetch)). None carries
`access-control-allow-credentials`: Bead's credential is no cookie but the request's own (section
15.5), so every request to it is one without credentials, for which the Fetch Standard reads `*` as
a wildcard ([§3.3.4](https://fetch.spec.whatwg.org/#http-new-header-syntax)). A preflight is an
`OPTIONS` that carries `Access-Control-Request-Method`: from an origin `origins` names, it is
answered 204, its body empty, with `access-control-allow-methods: GET, POST, DELETE`,
`access-control-allow-headers` naming `authorization`, then the preflight's
`Access-Control-Request-Headers`, its lines joined by ", "
([RFC 9110 §5.3](https://www.rfc-editor.org/rfc/rfc9110#section-5.3)), when it asks any, then `*` —
`authorization` named since no wildcard covers it, the names asked since a browser may cache a name
where it caches no wildcard; no `Vary` names what was asked, since no cache stores an answer to
`OPTIONS` ([RFC 9110 §9.3.7](https://www.rfc-editor.org/rfc/rfc9110#section-9.3.7)) — and
`access-control-max-age: 7200`, whatever method it asks for: the browser judges its request against
them. A preflight is no refusal, draws no connection, and is told by none; any other `OPTIONS` is a
method the server does not take (section 15.6). A page of the server's own origin, its scheme the
server's, needs none; a page of its authority under the other scheme is another origin to its
browser, which the test above takes as the server's own, and is answered CORS only when `origins`
names it. Whether a page reaches a server on the loopback or a private address is its browser's to
judge, by its local network permission, never a field the server writes. A WebSocket server answers
no CORS: no same-origin policy guards an upgrade (section 15.2).

A request's host is its authority's host, its port aside, since a browser leaves a scheme's
default port out ([RFC 9110 §4.2.3](https://www.rfc-editor.org/rfc/rfc9110#section-4.2.3)), in the
form the field carries it, an IDN host in its punycode, compared ASCII case-insensitively. Every
server takes `localhost`, a name that ends in `.localhost`, an IPv6 address in brackets and an
`IPv4address`: a page cannot rebind its name to an IP literal, since no name a browser fetches is
written as one, nor to a localhost name where its resolver answers it with the loopback itself, as
[RFC 6761 §6.3](https://www.rfc-editor.org/rfc/rfc6761#section-6.3) asks of resolvers and caching
servers; a user agent that sends one on to a resolver that does not is the residual. `hosts` takes
those it lists besides, each a host without its port, none when it lists none or is not given, and
`*`, alone in it, takes every host, an empty one and none, and makes none of their origins its own.
Any other host, an empty one and none are refused 403, `host-refused` (section 15.6). Over HTTP/2
neither an empty authority nor none comes to be judged: its stream is reset first. A server is
refused as it is built a `hosts` entry with a port, an empty one, one that is no host, or `*` beside
another; and an `origins` entry that is `*` or `null`, or not an origin as
[RFC 6454 §6.2](https://www.rfc-editor.org/rfc/rfc6454#section-6.2) serializes it. Since a page that
rebinds its name to the server's address names its own `Host`, `hosts` is what refuses it, and,
under `*`, the origin's test, which takes no origin as the server's own by a host it did not name: a
server a browser reaches by a name names it in `hosts`. A WebSocket server takes both alike on an
upgrade (section 15.2).

A client's address is its socket's, an IPv4 address an IPv6 socket carries mapped read as that IPv4
address ([RFC 4291 §2.5.5.2](https://www.rfc-editor.org/rfc/rfc4291#section-2.5.5.2)). A server,
over HTTP or over WebSocket alike, may be told the proxies it trusts, `trustedProxies`, each an IP
address in the form a server listens on, or a network, that address followed by `/` and its
prefix's length ([RFC 4632 §3.1](https://www.rfc-editor.org/rfc/rfc4632#section-3.1),
[RFC 4291 §2.3](https://www.rfc-editor.org/rfc/rfc4291#section-2.3)), from 1, its bits past the
prefix zero; none when not given, the loopback among them. A server is refused as it is built any
other entry: a name, and a network of prefix 0, which would trust what every client writes. It may
be told besides how many proxies on every path to it `trustedProxies` does not name,
`unnamedProxies` — one each for a proxy whose addresses its platform does not publish; a proxy
whose addresses are published is named, never counted — a whole number from 0 to 8, 0 when not
given; any other is refused as it is built, the count of every hop among it. A proxy it names costs
none of the count, whatever the order, so a count is of the proxies it does not name alone: unlike
a count of every hop
([Envoy](https://www.envoyproxy.io/docs/envoy/latest/api-v3/extensions/http/original_ip_detection/xff/v3/xff.proto),
`trust proxy` n), a proxy both named and counted gives the client one entry it wrote. A count is
believed as told: a request that reaches the server by a path with fewer such proxies — straight to
its socket, or past a proxy it counts — brings entries its client wrote where those proxies' would
be, and is read by them, any address the list holds among them passed free; a server so reachable
names its proxies instead. The walk starts at the socket's address. While the address reached is
one `trustedProxies` holds, or one it does not while fewer than `unnamedProxies` such addresses
were passed, which then counts it, the next entry of the request's `X-Forwarded-For` — at a
WebSocket's address, its upgrade's — its lines joined by ", "
([RFC 9110 §5.3](https://www.rfc-editor.org/rfc/rfc9110#section-5.3)) and read from the right, is
the client's, when that entry is an address: an IPv4 address, or an IPv6 address without a zone,
bare, or as [RFC 7239 §6](https://www.rfc-editor.org/rfc/rfc7239#section-6) writes a node unquoted
— an IPv4 address followed by `:` and a port, an IPv6 address in brackets, followed or not by `:`
and a port — its port dropped. Any other entry, a zone, a name or `unknown` among them, or the
field's end, ends the walk. Every address so read is held in one form, for its bound per address,
its handle and its refusals: an IPv4-mapped address as that IPv4 address, an IPv6 address in the
text [RFC 5952 §4](https://www.rfc-editor.org/rfc/rfc5952#section-4) recommends, hexadecimal
throughout. Its port is the socket's, the nearest proxy's connection's behind one. A server reads no
`Forwarded` ([RFC 7239](https://www.rfc-editor.org/rfc/rfc7239)), which a proxy that writes
`X-Forwarded-For` would pass on as its client wrote it
([§8.1](https://www.rfc-editor.org/rfc/rfc7239#section-8.1)). A proxy it neither names nor counts
is a client as any other: its clients are its address, which its bound per address counts and its
refusals tell. A bound by address counts as one the users behind one NAT, and as many the addresses
of one IPv6 network. A WebSocket server bounds its connections, in all and by address, by the same
two bounds, judged at its upgrade (section 15.2, step 8); an HTTP server's and a WebSocket server's
are counted apart, each by its own server. Behind a proxy it neither names nor counts, every client
is the proxy's address, as over HTTP.

A server listens on `localhost`, both loopbacks — the IPv4 one, `127.0.0.1`
([RFC 6890 §2.2.2](https://www.rfc-editor.org/rfc/rfc6890#section-2.2.2)), and the IPv6 one, `::1`
([RFC 4291 §2.5.3](https://www.rfc-editor.org/rfc/rfc4291#section-2.5.3)), on one port — unless it
is given an address: `localhost`, which names both and is never resolved; or an `IPv4address` or
an `IPv6address` of
[RFC 3986 §3.2.2](https://www.rfc-editor.org/rfc/rfc3986#section-3.2.2), bare, with no zone, and
not IPv4-mapped ([RFC 4291 §2.5.5.2](https://www.rfc-editor.org/rfc/rfc4291#section-2.5.5.2)),
which it listens on alone; never another name, which another host would resolve otherwise. On
`localhost` it binds `127.0.0.1` first, on the port it is given or on one drawn there, then `::1` on
that port, taking no IPv4 there. A port another socket holds on either family fails its start; a
port drawn is drawn again, eight times at most. Where the IPv6 loopback is absent, its bind refused
for want of the address or of the family, it listens on `127.0.0.1` alone, and reports `127.0.0.1`
as its address in place of `localhost`. A server the network reaches is one its application opened
to it, `0.0.0.0` or `::` among them ([CWE-1327](https://cwe.mitre.org/data/definitions/1327.html)).
Its address keeps the network out, and `hosts` a page on its own machine that rebinds its name to
it; neither stands for the other. A client connects `localhost`, over a dialer it owns, to
`127.0.0.1` first, then to `::1`, racing them ([RFC 8305](https://www.rfc-editor.org/rfc/rfc8305))
(section 13.4). A server given `::1` alone leaves `127.0.0.1`'s port to any process that listens
there, which then answers every such connect by a `localhost` name. A server given `127.0.0.1` alone
leaves `::1`'s port to a process that answers a client that tries the IPv6 loopback first: a
browser, a client of another library, or one over a dialer it does not own.

### In memory

15.13. An in-memory transport connects a client's router and a server's router of one process. A
connect draws a connection on its server's side, its handle's type `MEMORY` (section 15.1), handed
with the address and the port its client gave as it connected, or `local` and none. Each envelope
is copied as it is sent, and handed on whole, once, in the order it was sent, in a later turn than
its send, never within it. What its server sends as it draws a connection is handed on once that
connection opens, before its connect settles, unless its router paused the connection, which holds
it (section 15.12). It carries the credential a client hands with a request beside it, any field
value (section 15.5), and none toward a client: a server's command that presents `ELSEWHERE` over it
fails before it goes, `DESTINATION_UNREACHABLE` (section 13.4). It never leaves the process, so both
its ends are secure. It carries transfers under its routers' limits, and holds no bound, heartbeat
or timeout of its own. Either end closes a connection, its other end told in a later turn, the close
clean at the end that closed it. A server's transport that stops closes every
connection it holds and takes no connect; a client's connect then fails before anything goes.

### Joined

15.14. A server MAY take its connections from several transports through one that joins them. A
joined transport hands on each transport's events with the handle that transport drew, and each
connection's sending, closing, credential, security and the procedures it takes are its own
transport's. It MUST refuse to join two transports whose handles might be one (decision 0025). A
join is refused, as it is built, for the first of these reasons that applies, each judged over every
transport before the next: none is given; one given is no transport; one names no type of its
handles, as a join names none; two name one type, the refusal naming the first type given again;
one runs on a clock other than the first's, or names none (decision 0011). A join reads each
transport's type once, in the order given, and only then each one's clock, once, in the same order;
what a transport throws as it is read is no refusal of the join's, and reaches its caller as thrown.
A side's sentences are its own, as section 16.10 has them. A joined transport's stop stops each,
and its bounds and its gauges reach each, as section 15.1 has a transport's. It serves no port of its
own: one port for two transports comes from a proxy in front of them.

### A connect

_Vectors: `connectTargets`, `connectTargetRefusals`, `subprotocolLists`._

15.15. A client's connect ends in one of five ways: its connection opens; it is cancelled; its time,
`transportClient.connectTimeout`, runs out; its application disposes of its client, ending the attempt
under way; or, over a broker, its participant stops (section 15.21). Each of the last four ends what
it awaits at once: its credential, its server's answer, what sends its requests or its upgrade, its
own or one its application supplies. The connect fails, told apart as cancelled, timed out, disposed
or stopped, and its client is closed. The first of these ends to come is the one it fails by. A
dispose, a timeout or a stop that finds the signal already ended comes second to it. A refusal the
connect already read is what it fails with, and an end that comes after it replaces nothing. A
reconnection's attempt so ended leaves the reconnection to go on, unless the reconnection's own
signal ends it, or its client's dispose or its participant's stop, each of which ends it as that
signal does. The attempt's end is told to what it
awaits: its credential's ask hears it by the signal it is asked with, whether the attempt opened or
not, and what that telling throws or holds reaches neither the connect nor its refusal. What the
connect draws as it ends, or after it ends, is let go, and its server told where the transport can
tell it: over HTTP a `DELETE` of the connection drawn (section 15.4), over a WebSocket a close of
the socket, in memory the close of its connection, over a Web Worker its `bead-close`, over a broker
a RESET of its pair (section 15.21). A credential
that settles after the attempt ends is never written, and a late failure is dropped. These bounds
hold what the connect awaits; work its application's code does before it returns is its platform's.
A client's dispose closes its open connection cleanly, as its disconnect does, then lets go of what
it holds. It is final: a connect or a reconnection made after it is its application's misuse,
refused before anything of the client moves, and a dispose after it settles with it, as a
participant's does (section 15.21). A disconnect its dispose finds still waiting on its server,
on the answer to its `DELETE` or to its socket's close, is cut short: its close is told once, as
that disconnect asked, before the dispose settles, and nothing its server answers after is told.
A disconnect whose own end came first tells its own close, once. Once its dispose settles, failed
or not, a client is closed, whatever its state before it, one never connected among them. A
transport client judges these before anything of its connect moves, in this order, and the first
that fails refuses it: its dispose; its timeout (section 1.4); what its transport is given to reach
its server; its state; then a signal that has already ended it. Over HTTP or over a WebSocket, what
it is given is its port, a whole number from 1 to 65,535, refused as its timeout is; its host
(section 13.4); its path (section 15.40); over a WebSocket, a list of subprotocols a client does
not offer (section 15.2), then a credential that is no field value
(section 15.5), then one, given or still to be asked of its provider, that it would carry off the
machine in the clear, judged on the host it read; then a credential its platform's WebSocket cannot
write ([`docs/support.md`](../docs/support.md), "Differences"). In memory it is its server, its
address, then its port where it gives one, a whole number from 0 to 65,535; over a broker, its
server's name, then its participant's dispose (section
15.21); over a Web Worker, nothing. A connect so refused moves nothing of its client: its state, its
security and the target a reconnection connects to stay as they were. A refusal of its host names
nothing of it, nor carries a reading of it as its cause, as no refusal of a broker's URL does
(section 15.26).

A connect whose timeout its clock cannot arm fails before anything goes to its server, its client
closed: none goes on without the bound it was given. A clock that arms no timer is its application's
misuse. A reconnection ends at the attempt or the wait that met it. Over HTTP, a client whose clock
refuses it the wait before a listen, the wait before it sends again or its `inactivityTimeout` loses
its connection: its `error` tells what the clock refused, then its close comes, unclean.

A client is reconnecting before its application is told of the reconnection, and nothing goes on the
connection it replaces from then on. A send, a disconnect, a connect and a second reconnection asked
by a listener it tells are refused. A dispose made there ends the reconnection. The replaced
connection's server is told of its end, and the application is told no close.

A reconnection ended as its last attempt opened closes what that attempt opened, as a disconnect
does, and settles once that close is told. Where that connection is already closing or gone, by a
dispose, a disconnect or its server, it settles at once, and that close is told on its own. It
closes no connection its client opened since, and writes nothing over its state.

### Broker

_Vectors: `parcels`, `parcelRefusals`._

15.16. A broker joins a server and its clients through their participants. A participant is one
link of a side to a broker — its adapter's client (section 15.24) — and holds an inbox, the topic
every parcel of its connections reaches, which it subscribes as its link starts, before anything of
it goes. A server's transport over a participant serves names, each the topic of a server, which
every participant serving it shares in a group. A side refuses to build a server's transport over
a participant whose names give one name twice, or name one that another server's transport of that
participant has. A server's transport has its names from its building until its dispose settled,
whatever its outcome: neither its stop nor a start that fails gives one back. A connection is
placed once, as it opens: a
client's OPEN goes to a server's name, the broker hands it to one participant serving it — the one
its shared subscription, its queue's competing consumers or its queue group picks, as a listening
socket's accept takes one connection — and every parcel of the connection after it goes from one
participant's inbox to the other's. A request never goes to a server's name, so a call, its cancel,
its chunks, its credits, its notifications and its server's commands reach the participant that
accepted its connection, and no other: its session stays one connection's (sections 13.3, 13.4),
and its calls spread across a name's participants by connection, as HTTP/2's do across servers
([RFC 9113 §5.1](https://www.rfc-editor.org/rfc/rfc9113#section-5.1)). A topic is a sequence of
tokens, each 1 to 64 characters of base64url's alphabet
([RFC 4648 §5](https://www.rfc-editor.org/rfc/rfc4648#section-5)): a participant's inbox, its root,
`i` and its id; a server's name, its root, `s` and the name; a participant's departure (section
15.21), its root, `d` and its id. The root is `bead` unless its application gives another, one for
every participant of a deployment. A participant's id is the identity its broker authenticates its
link by, a token, never one a side draws; a side refuses to build a participant whose id is no
token. Each broker writes a topic as its binding says.

15.17. A parcel is one message of the broker, and each message one parcel, its bytes the message's
payload: its layout on a byte, `0xB1`, `0xB2` to `0xBF` the layouts to come; its kind on a byte;
its flags on a byte; a byte kept, 0; its opener's half on 8 bytes and its acceptor's half on 8,
each drawn by its end from a cryptographic source, never all zero, the acceptor's zero on an OPEN
and a REFUSE, both zero on a GONE; its sequence on 8 bytes, at most 2⁵³ − 1 (section 1.2), 0 on a
RESET and a GONE; then its body:

| Kind     | Byte | Sent by                           | Its body                                                                                                                                                       |
| -------- | ---- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPEN`   | 0x01 | a client, to a server's name      | its id's length on 1 byte and its id, its incarnation on 16 bytes, its receive bound on 4                                                                      |
| `ACCEPT` | 0x02 | a server, to the client's inbox   | the same, of the server's participant                                                                                                                          |
| `REFUSE` | 0x03 | a server, to the client's inbox   | a status on 2 bytes: 400 `malformed`, 426 `layout-refused` then the layouts it reads, a byte each, or 503 `busy`                                               |
| `DATA`   | 0x04 | either end                        | with `CREDENTIAL`, its length on 2 bytes and its credential; an envelope, or a part of one                                                                     |
| `PING`   | 0x05 | either end                        | none                                                                                                                                                           |
| `PONG`   | 0x06 | either end                        | the sequence of the PING it answers, on 8 bytes                                                                                                                |
| `CLOSE`  | 0x07 | either end                        | a code on 2 bytes, a WebSocket's ([RFC 6455 §7.4.1](https://www.rfc-editor.org/rfc/rfc6455#section-7.4.1)): 1000, 1001, 1002, 1009, 4000 lost, 4001 unanswered |
| `RESET`  | 0x08 | either end                        | none                                                                                                                                                           |
| `GONE`   | 0x09 | a broker, as a participant's will | its incarnation on 16 bytes, its id's length on 1 byte and its id                                                                                              |

The flags are `MORE` 0x01 and `CREDENTIAL` 0x02, on a DATA, and `SECURE` 0x04, on an OPEN and an
ACCEPT. Every layout keeps a parcel's first 28 bytes, an OPEN's id at the head of its body, and a
REFUSE whole, so a side reads the prefix of a layout to come. 0x00 is never a kind; 0x0A to 0x7F
are the kinds to come, and a parcel of one, taken in its order, closes its connection with 1002;
0x80 to 0xFF are advisory, taken in their order and skipped, whatever their flags, their kept byte
and their body. A side drops in silence, and reports, a message that is no parcel — under 28 bytes,
or whose first byte is outside 0xB1–0xBF — and closes with 1002, reporting it, a connection whose
parcel does not read: a kind to come, a parcel of a layout to come on a connection open, a flag its
kind does not take, a byte kept that is not 0, a half zero where it may not be or not zero where it
must be, a body not its kind's, an OPEN's, an ACCEPT's or a GONE's id that is no token, whatever
its layout, an ACCEPT's receive bound under 1,024, a GONE or a RESET with a sequence, any other with
none. An OPEN that does not read names no connection: the participant it reaches drops it,
answering nothing, and reports it, naming nothing of its id, as it reports a message that is no
parcel. An OPEN's receive bound under 1,024 is its acceptor's to refuse (section 15.18). No parcel
is written that a side refuses. An envelope is no parcel, and a parcel no envelope: their first bytes
never meet.

15.18. A client opens a connection by an OPEN to a server's name, its sequence 1, naming its half,
its id, its incarnation (section 15.21) and its receive bound — the largest parcel its inbox takes
whole, 1,024 bytes at least — marked `SECURE` when its own leg is (section 15.22). It sends nothing
else on that connection until it is answered. A participant serving the name that takes an OPEN
answers it from its own inbox to the one the OPEN names, its sequence 1, judging in this order: an
OPEN of a layout to come is refused 426 `layout-refused`, naming the layouts it reads; one whose
receive bound is under 1,024, 400 `malformed`; one whose id and half name a connection it holds, or
an OPEN it holds, is a copy, dropped in silence; one its server is not open to take, never started,
its start not settled, or its stop or its participant's begun, 503 `busy`, whether its participant's
link is up or not. An OPEN to a name left held is dropped before any of this where section 15.21 says
so. Past `maximumConnectionsPerAddress` (section 15.12), counting the connections of
the OPEN's id, an OPEN takes the place of that id's oldest half-open connection; past
`maximumConnections`, it takes the place of the oldest half-open connection it holds; where there is
none to take, it is refused 503 `busy`. A refusal is told as section 15.1 tells one, the client's id
its address and no port,
and ends the connection at both ends. While its participant's link is not up (section 15.21), it
holds an OPEN it would answer, unanswered, and answers it once that link is up, its `acceptTimeout`
running from that ACCEPT. A held OPEN takes its place in those bounds as a half-open connection,
the oldest the first that came, and one whose place an OPEN takes is refused 503 `busy`, so that
its client learns at once. Any other OPEN it answers with an ACCEPT, naming its own half, id,
incarnation and receive bound, marked `SECURE` when its own leg is: the connection is then
half-open, takes its
place in those bounds, and carries nothing else from it. The oldest half-open connection is the one
whose ACCEPT went first. A half-open connection whose place an OPEN takes is forgotten, telling
nothing, and a RESET of its pair goes to the inbox its OPEN named before that OPEN's ACCEPT, so that
its client learns at once. This is how TCP recycles its oldest half-open connection under a SYN
flood ([RFC 4987 §3.4](https://www.rfc-editor.org/rfc/rfc4987#section-3.4)). The client's connect
takes the first ACCEPT or REFUSE naming its half, within its time (section 15.15): on a REFUSE it
fails naming its status and reason (section 15.6); on an ACCEPT it
opens, its connection named by both halves, and its client sends at once a PING of sequence 2 naming
them. A broker that says nothing serves the name fails it at once. Where its adapter offers a
message's life, the OPEN lives in its broker its connect's time left (section 15.15), none when its
time is without end, so that one no participant took in time is deleted there rather than taken
late. The server tells its router the connection, drawing its handle (section 15.1), as it takes the
client's first parcel naming both halves, which proves the client reads the inbox it named, and
forgets a half-open connection, telling nothing, once `acceptTimeout` passes without it or a RESET
names it. An ACCEPT of a connect that took another, ended or never was — a second participant's, to
which its broker handed the OPEN again, one past its connect's end, each of several serving a name
with no group — is answered with a RESET of its pair, to the inbox it names. A name served by
several participants is served in a group; a participant serving one in a group unsubscribes it
while it holds `maximumConnections` connections whose client's first parcel came, never counting a
half-open one, and subscribes it again once it holds fewer. What an OPEN claims of its id is its
own: a flood of OPENs that takes each place faster than a client's first parcel comes, or that
takes `maximumConnectionsPerAddress` places of its id, still holds that client off. A first parcel
that carries what its OPEN claimed, so that its acceptor holds nothing before it
([RFC 4987 §3.6](https://www.rfc-editor.org/rfc/rfc4987#section-3.6)), is ahead.

15.19. Each end numbers the parcels it sends on a connection, from 1, one more each, but a RESET
and a GONE, and its receiver hands them on in that order, each once. A parcel below the next one
awaited is a copy, and dropped in silence: what its broker delivered again; so a request's copy
never reaches the router, whether its call is open, ended or its call id drawn again (sections
9.1, 9.2). A parcel past the next one awaited is a loss, since a broker keeps one publisher's order
on one topic ([MQTT 5.0 §4.6](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html))
and resends nothing into a link that kept no session: its connection is lost, a CLOSE of 4000
sent, its close unclean, and the side reports it, naming the sequence awaited and the one that
came (section 15.1). So nothing overtakes on a connection: a cancel never comes before its
request. An adapter delivers at least once, its broker acknowledging each publication it took and
its adapter holding what it publishes to the quota its broker gives, or at most once, acknowledging
none; either holds within its broker's queue
alone, and a message its broker drops leaves a loss. A participant takes a message — hands it on,
holds it for a connection its router paused (section 15.12), or drops it as a copy — before it
acknowledges it to its broker, and acknowledges it then, never once its router is done with it. A
participant whose application requires delivery at least once of an adapter that gives it at most
once is refused as it is built.

15.20. A parcel toward a peer never passes the smaller of that peer's receive bound and the largest
its own adapter publishes to the peer's inbox. A DATA whose envelope would pass it goes in parts:
DATA parcels one after the other, nothing else of that direction between them, each as large as
that bound lets it but the last, which takes what is left, of one byte at least, `MORE` on each but
the last, a credential on the first alone. The receiver hands the envelope on once its last part
came, whole, as a WebSocket's message in fragments is one
([RFC 6455 §5.4](https://www.rfc-editor.org/rfc/rfc6455#section-5.4)), and as a TCP segment is
held to the MSS its peer announced
([RFC 9293 §3.7.1](https://www.rfc-editor.org/rfc/rfc9293#section-3.7.1)). It takes an envelope of
`maximumEnvelopeBytes` at least in parts; past its own `maximumEnvelopePartsBytes` —
`maximumEnvelopeBytes` by default — it closes the connection with a CLOSE of 1009; a part that
would take what its participant holds in parts past `heldBytesBudget`, or parts that come slower
than `minimumBodyBytesPerSecond` once `bodyGracePeriod` passed since an envelope's first part, on
its clock, as section 15.12 holds a body, lose their connection, a CLOSE of 4000; each reported,
naming the bound and its value. A broker's bound so bounds a parcel, never an envelope, and a
router's limits are the same over every broker (section 12.2).

15.21. A connection ends by a CLOSE, sequenced, once all before it was handed on, clean when its
code is 1000 and unclean otherwise, its sender forgetting the connection as it sends it; or by a
RESET, at once, unclean, whatever its order. A parcel of a pair its receiver does not hold is
dropped in silence, but an ACCEPT, answered as section 15.18 says. A parcel its broker refuses, or
says no subscriber takes, ends its connection, unclean, as a dropped socket does: its peer's inbox
is gone. One its broker or its adapter refuses is reported, naming the refusal; one no subscriber
takes, or one failed by its participant's stop or its link's loss, is not (section 15.1). A refusal
its broker gave before that loss is still reported, unless that stop came after the parcel went.
What ends a client's connection while its connect is under way is an end of that connect like
those of section 15.15: the first to come fails it, and it is not reported. A REFUSE, or its link's
loss, that comes while the connect awaits its answer is one too. Its broker's own answer to its
OPEN, a refusal or that no subscriber takes it, fails the connect as well, but an end that comes
before the connect fails by it is the one that connect fails by. Its link's loss, or its takeover,
waits for that answer where it has not come: its adapter gives it right behind the loss (section
15.24), and the connect fails by it where it is a refusal or that no subscriber takes the OPEN, and
by the loss otherwise. Its timeout, its cancel and its participant's stop end that wait. A refusal
or a loss of its own fails it in its own words, its cause; its link's loss or its takeover fails it
as it fails a connect still awaiting its answer; and its server's CLOSE or RESET, its peer's GONE,
or a parcel no subscriber takes fails it as its server's close. Of a client's connections, a refusal
is reported only of the one its connect returned open last, whether its client holds it or let it
go. A refusal of any other is dropped whenever it comes: one of a connection whose connect is under
way or ended without opening, or of one that a later connection's opening replaced. An ACCEPT that
comes as its connect gives up is let go by a RESET of its pair. It says nothing to a connect its
client made since. Its client sends that RESET when the ACCEPT came first, and drops its refusal;
otherwise its participant sends it, holding no connection of that pair, and reports its refusal as
it reports any parcel of no connection (section 15.1). Each end PINGs a connection once nothing of
it has come for `heartbeat` — 30 seconds by default, or never — and closes it with 4001 when nothing
of it has come by `heartbeat` after that PING; any parcel answers, and a PING waits behind what was
sent before it. The heartbeat runs on the platform's clock, as a WebSocket's does (section 15.3). A
participant's link keeps no broker session, and each time it connects the participant draws an
incarnation, 16 bytes from a cryptographic source; each connection is bound to its peer's. A
participant whose link goes down closes each of its connections, unclean, and connects anew as
another incarnation, its inbox held and its names asked again before anything goes, and sends a
RESET to each peer it held a connection with once it tells
`up` and its servers' transports have answered the OPENs they held; a reconnection that ends sends
none of them. Its link connects from its adapter's start until it tells `up`, the subscriptions of
its inbox and of the names it asks before `up` among it, and holds no connection until then; its
link is up from that `up` until it hears it lost, taken over or stopped. A server's start that links
its participant, whether it begins that link or joins one that another start or a connect began,
asks its names once that link tells `up`. A name that fails there fails that start alone: its
participant keeps the link, unless its broker ends it, and another server's start is judged by its
own names. No order holds between the names of starts that joined one link. A link asks, before its
`up`, no name of a server whose start has not asked it. Once its broker holds the inbox of a link
anew, it asks together the names of its servers' transports that are started or whose start has
asked them, none of them awaiting another's answer: the transports in the order they were made, and
each one's names in the order it was given them. It tells `up` once each of those names has settled.
As it links anew, a name whose subscription fails, refused by its broker or by its adapter or failed
past its adapter's bound (sections 15.24, 15.27, 15.34), is left unheld, and `up` goes on without
it. A name whose subscription fails as its group returns under `maximumConnections` (section 15.18)
is left unheld as well. Either is reported by the server's transport that has the name, and by it
alone: neither its participant nor another of its transports reports it. Where one end of the link
refuses several of a transport's names (section 15.27), that transport reports it once, by one of
them. Nothing asks such a name again until that server's next start, its group's next return under
that bound, or its participant's next link, which asks it whatever failed it; a connection that
opens or ends asks nothing of it. An attempt that fails once its adapter's start settled, its
inbox's subscription refused for instance, ends that link by its adapter's stop, within that stop's
bounds (sections 15.24, 15.26, 15.33), before it fails, so that its next attempt or start links
anew, and holds no name it was granted; a stop called meanwhile waits for that end. A server's
transport that serves holds each OPEN its broker hands it then, unanswered (section 15.18), and once
its participant tells `up` answers each in the order it came, before any that comes later. A loss
heard before `up` keeps them for the next link. Its stop or its participant's refuses each 503
`busy` while its participant's adapter's link is established (sections 15.26, 15.33), and forgets
the rest; a takeover, or the end of its participant's reconnection, forgets each. An OPEN forgotten
is told nothing, and its client's connect fails in its own time. A client's connect made as its
participant's link connects waits for `up`: a takeover then fails it at once, as it fails a connect
still awaiting its answer, and the end of that reconnection fails it at once in that end's words. A
loss heard as its link connects fails that attempt, and ends that link's subscriptions and its
incarnation, telling nothing, so that its next link holds no subscription a former link held; the
OPENs its server's transports hold stay held for the next link. A takeover heard then fences it, as
at any other time, unless its stop is under way, which ends the link itself. A link lost is linked
again at once, unless its reconnection had brought it and it was lost too soon: before its `up`, or
within a second of it, on its clock. Its reconnection then waits first: a second, or its delay where
that is fixed and longer. Such a link is no attempt that failed, on either side of its `up`: the
attempts and their delays begin anew from it. A delay that is a function is not asked for it, and is
given no previous delay for the next attempt that fails. Its wait is told as attempt 0. An attempt
whose inbox its broker refused brought no link and has failed, whether or not that refusal ended the
link: it is counted, and its delay waited as it is. So a broker that ends each link as it refuses a
name, or soon after its `up`, is linked again at once the first time, then no faster than once a
second, whatever the delay, and no maximum ends that reconnection: a maximum ends one only where
that many attempts in a row brought no link. Its reconnection is its application's to bound, by its
attempts, by a signal, or not at all, and ends at once when the participant stops, in a wait or once
its attempt under way failed, no wait told after it, the stop its cause unless its signal ended
first. Once it ends, the participant reports it, and its next start or connect links it anew. A
reconnection its participant's stop ends is reported before that stop tells `stopped`, and the stop
settles after both. A participant's stop ends its link in place, and with it what is under way as it
is called: if its link is up, it lets go of each name its broker holds or was asked to hold on the
link, each kept wanted for its next link, and closes each of its connections with a CLOSE of 1001,
its names' unsubscriptions handed first. From its call it asks no name again: the room those CLOSEs
leave in a group (section 15.18) counts at its next link. It then awaits its broker's word on each
name, within its adapter's bound (section 15.24), or until it hears its link lost, refusing 503
`busy` an OPEN its broker hands it meanwhile (section 15.18), then stops its adapter, which sends
what it was handed, those CLOSEs among it, then has its broker let go of each subscription of the
link, before it ends the link so that its broker publishes no will (section 15.24), its incarnation
ending with the link. Once its broker let a name go, an OPEN to it reaches another participant
serving it, waits in its queue (section 15.38), or finds no subscriber. A name its broker refuses to
let go, or does not let go within that bound, is reported unless its link was lost meanwhile, and
stays held until the link ends. A name it lets go while its subscription awaits its answer is never
held, and that subscription's refusal is not reported: a server's start that asked it settles
started, the name kept wanted for its next link. A name whose let-go a server's transport has under
way, as it stops or at `maximumConnections`, is not asked again: the stop awaits that let-go. Once
its adapter's stop settled, nothing that link was asked is awaited any more, its session having
ended with it (sections 15.26, 15.33; [MQTT 5.0 §3.1.2.11.2,
§3.14](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html); [AMQP 1.0
§2.4.3](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-transport-v1.0-os.html#section-connections);
[AMQP 1.0
§2.5.2](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-transport-v1.0-os.html#section-sessions)):
a server's start whose subscription had no answer settles started, its name kept wanted for its next
link, and a server's stop settles. A subscription its adapter's stop fails is one that had no
answer, and is not reported. A participant that stops as its link connects, at its start or at an
attempt of its reconnection, fails that link, stopped as it started, though it heard that link lost
before its stop: it lets go of no name itself, gives up its adapter's start under way and ends its
link once that start settled, never while it runs, so that nothing that start linked or subscribed
outlives the stop, nor meets its id's next link. A stop called again settles with the first, and a
start made while a stop is under way is its application's misuse. A client's connect made before its
participant's stop settles fails at once, stopped as it connected unless another of its ends came
first (section 15.15), whether it awaits its participant's link, its answer or its opening. A
client's reconnection under way, or called, before the stop settles ends as its own signal ends it
(section 15.15), at once, in a wait or once its attempt under way failed, no wait told after it, the
stop its cause unless its signal or its client's dispose ended it first. What a stop ended is told
as that stop's, though a start follows it at once. Once its stop settled, its broker hands the
participant nothing: a parcel to its inbox, or to a name no other participant serves, finds no
subscriber, except an OPEN a name's queue holds through the stop (section 15.38), by the word of the
broker its link reached, whatever another node of a cluster still routes. It is then as one whose
reconnection ended: its start, a server's start over it, or a client's connect or reconnection over
it links it anew as another incarnation, its inbox and the names its servers' transports serve
subscribed again before anything goes; its transports and their routers are kept, and an OPEN that a
name's queue holds through the stop is served at that link within its life (section 15.38). Once it
tells `up` and its servers' transports have answered the OPENs they held, it sends a RESET to each
peer whose CLOSE its broker did not take as it stopped. A RESET of a connection that a server's
transport held waits for the name its OPEN came to, where a server's start is asking that name, this
server's or another's: a client that connects again at that RESET then finds its name served. No
other name delays it. A stop or a dispose called meanwhile sends each RESET still waiting beside its
CLOSEs. One its broker does not take as its participant stops waits for the next link, as a CLOSE
does; one sent at an `up` is sent once, whatever becomes of it. An attempt that fails before `up`
leaves those RESETs for the next link that tells it. A participant's dispose stops it and is final:
its start, and a client's connect or reconnection or a server's start over it, made after its
dispose, is its application's misuse, refused before anything of the participant, the client or the
server moves; a stop or a dispose after it settles with it. A failure an adapter's start or
subscription meets as a client's connect links its participant, its adapter's misuse among them,
fails that connect, which another attempt may mend. A participant whose link its broker ends for
another link of its id, a takeover, closes each of its connections, unclean, reports it, and
connects no more until its application starts it again, a stop leaving that fence: its server's
transports take no OPEN and its clients' connects fail, naming it, so that two holders of one id
never take each other over without end; the later link keeps the id. A participant whose adapter
leaves a will has its broker publish, once it loses the link without a clean end, a GONE of its
incarnation to its departure; it subscribes the departure of each peer it holds a connection with
while it holds one, and closes, unclean, each connection bound to the id and incarnation a GONE
names, never another. A departure its broker refuses, or whose subscription its adapter fails past
its bound, is not asked again while that connection lasts: that peer's end is found by its
heartbeat, where it has one, and otherwise when its peer's connection ends. A server's start fails
at the first of its names whose subscription fails, awaiting neither its other names' answers nor
another server's. It then serves nothing: as it fails, it lets go of each name its broker holds or
was asked to hold for it, as its stop does, so that no later answer and no later link serves one. It
does not await its broker's word on them, which the next start over such a name awaits before it
asks that name again, this transport's or another's (section 15.16). A server's transport that stops
takes no OPEN, a REFUSE 503 answering one that comes, lets go of each name its broker holds or was
asked to hold for it, and closes each connection with a CLOSE of 1001, its names' unsubscriptions
handed to its adapter first, never behind a subscription's answer. It settles once its broker's word
on each name came, within its adapter's bound (section 15.24), or once its participant heard the
link that asked it lost; its participant's link is kept. One that stops as it starts no longer waits
for that link, which its participant goes on starting. Two stops letting a name go ask its broker
once, and each awaits that answer. A link its participant heard lost, whether linked, linking or
stopping, answers nothing more on any link: its session ends with it, and nothing of it is sent
again ([MQTT 5.0 §3.1.2.11.2, §4.1,
§4.4](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html); [AMQP 1.0
§2.5.2](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-transport-v1.0-os.html#section-sessions)).
What its names' operations asked of it settles as its participant hears it lost, and nothing of it
fails but a subscription its broker had refused: a server's start, a rejoin or a relink's
subscription settles as one that did not hold, the name kept wanted for the next link, and a stop or
a let-go at `maximumConnections` settles then. A server's start made while its participant's link
connects anew after a loss, before that link asks its names, settles the same way: that link asks
its names, and one refused there is left unheld and reported by that server's transport. A refusal
its broker gave before its adapter tells that loss (section 15.24) fails what asked it, however
close the loss follows: a server's start fails, and no later link asks its names; the name of a
server already started is reported by its transport, and the next link asks it. An answer that comes
once the loss was told changes no names and is not reported, whenever it comes, and nothing of that
link holds back the next. A name let go while its subscription awaits its answer is never held, and
that subscription's refusal is not reported; until its let-go failed it is not among the names held,
though its broker may hand it an OPEN before it reads the let-go ([MQTT 5.0
§3.8.4](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)), refused 503 while a
server's transport has the name, and off topic otherwise. A name its broker refuses to let go, or
does not let go within that bound, is reported unless the link that asked it was lost, and stays
held, as does a subscription its broker confirmed while that let-go failed. Its broker may still
hand it some or every OPEN of the name, at its choice ([MQTT 5.0
§4.8.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)), beside whoever serves the
name by then, and a client's connect takes the first answer (section 15.18). So where no server's
transport of that participant has the name, or the one that has it never started or is closed, the
participant drops each in silence, telling and reporting nothing, and its client's connect goes on
with another's answer or ends in its own time. A transport open, starting or stopping judges it as
section 15.18 says. An OPEN so dropped, or refused by a server at `maximumConnections`, asks that
let-go again unless one is under way, a failure of it not reported again. A connection's end asks
nothing of it. The next start over the name, its transport's or another's (section 15.16), asks its
subscription again, a grant telling nothing, and the stop after that start lets it go, as do its
participant's stop and its link's end. Over MQTT 5 a name alone and the same name in its group are
two subscriptions ([MQTT 5.0 §3.8.4,
§4.8.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)): a start that serves the
name otherwise than its broker holds it asks the let-go again first, subscribes once the name is let
go, and fails where it is not. Its participant's stop, then its start, frees a name its broker
refuses to let go. Over AMQP 1.0 a name is one queue either way (section 15.32), and its let-go ends
or its link is lost (section 15.34). A name let go at `maximumConnections` follows the same rules,
its group's return under that bound standing for the next start and its next fill for the stop after
it (section 15.18).

15.22. A client's transport over a broker carries the credential a request presents, any field value
(section 15.5), on the first part of the DATA that carries the request, toward its server alone;
where its adapter offers a message's life, that part lives in its broker twice `heartbeat`, none
when `heartbeat` is without end, so that a credential waits there no longer than a live connection
may be silent; a server's carries none, and a client closes with 1002 a connection whose server's
DATA carries one. Every part of a DATA that carries an access token in its payload (section 13.13)
has that life too, since each holds some of it. A request presenting `ELSEWHERE` stands for what its
DATA carried (section 9.2, step 6), never for its broker's authentication of the participant that
published it, which stands for no request. A broker's transport is secure while its own leg and its
peer's are: its adapter's connection under TLS, its broker on the loopback, judged as section 13.4
judges a client's URL, or in memory, each end saying so of its own by the `SECURE` of its OPEN or
ACCEPT; a server's application may say otherwise of its own (section 13.4). A deployment's broker
lets a participant alone subscribe its inbox and its will alone publish to its departure, by the id
it authenticates, and lets serve a name only the participants its server's application runs: a
participant serving a name receives the credentials its clients present.

15.23. A broker paces no call: a subscription's notifications go to its subscriber's inbox, each on
its own connection and call id, at its own credit (sections 11.8 to 11.11), a transfer at its own
(section 12.4), and no notification goes once to a topic many read. What waits for its broker on a
connection — parcels its adapter has not had taken — is bounded at both ends by
`maximumUnsentBytes` (section 15.12): a parcel that would pass it loses the connection, a CLOSE of
4000, reported naming the bound. No parcel is retained: a side subscribes so its broker hands it
nothing retained, and drops in silence a retained message that comes all the same.

What a participant holds for a connection its router paused (section 15.12) is bounded by
`maximumHeldEnvelopeBytes`, apart from the parts `heldBytesBudget` bounds: an envelope that would
take it past it loses that connection, a CLOSE of 4000, reported naming the bound, and no other.
Nothing of a pause reaches the peer over a broker, so the participant holds, then loses. A
participant and its server's transport hold these bounds, besides those of section 15.12 they
name:

| Bound                       | By default             | Bounds                                                                 |
| --------------------------- | ---------------------- | ---------------------------------------------------------------------- |
| `heartbeat`                 | 30 s                   | how long a connection is silent before a PING, and a PING unanswered   |
| `acceptTimeout`             | 30 s                   | how long a half-open connection waits for its client's first parcel    |
| `maximumEnvelopePartsBytes` | `maximumEnvelopeBytes` | one envelope's parts together                                          |
| `heldBytesBudget`           | 268,435,456            | what a participant holds in parts, across its connections              |
| `maximumHeldEnvelopeBytes`  | `maximumUnsentBytes`   | the envelopes a participant holds for one connection its router paused |

`heartbeat` may be without end; `acceptTimeout` never is.

15.24. An adapter brings one broker's client, and offers its participant: the identity its broker
authenticates its link by; to start a link that keeps no broker session, which a signal gives up,
and to end it so that no will goes, what it was handed to publish before its end sent first within a
bound of its own, what has not gone by then failed, its end settled once its broker let go of each
subscription of its link, as its unsubscription lets one go, a later start a new link; to publish a
payload to a topic, said taken or refused by its broker; to subscribe a topic, said held or refused
by its broker within a bound of its own, past which it fails and its adapter asks its broker to let
go of what it may have installed (sections 15.27, 15.34), and to let it go, said let go by its
broker within a bound of its own, each message its broker sent of it before then handed on first, or
at once while its adapter attaches it again, nothing of it handed on yet (section 15.33); each
message it receives, with the topic it came to, and its acknowledgement; its link lost, and whether
another link of its identity took it over, told after each refusal its broker gave before that loss,
no refusal of that link given after it, and before its participant hears of the failure of any call
that loss fails; the largest payload a message to a topic carries, its inbox among them; the
delivery it gives, at least once or at most once; whether its leg is secure. A refusal its broker
gave, of a subscription or of a publication, fails its call with the one error each side's core has
for it. A participant may hear a call's failure after the loss told behind it, and that error tells
it from what the loss failed. Each call a link held settles once that link's loss is told. An
adapter has no dispose: the end of its link, by its stop or by any other cause, releases every
resource that link held, but a connection that still closes within its bound (sections 15.26,
15.33). A publication or a subscription to a topic that is not of tokens (section 15.16) is its
caller's misuse: every adapter, the in-memory one among them, refuses it as it is asked, naming no
topic, and sends nothing of it.
It may offer besides a subscription in a group, its broker handing each message to one member; a
will; a publication refused when no subscriber takes it; a message's life in its broker. A name
served by several participants needs groups. Each side's core holds an in-memory broker that offers
each of these: each message copied as it is published and handed on whole in a later turn than its
publish, in the order its publisher published it to that topic, once, or, as a test asks, again,
behind the next, never, or to another member of its group; a subscription let go once what it queued
to it before was handed on; a queue per subscriber bounded as it is given, past which a message is
dropped; a link lost or taken over, its will published. Its handles' type is `BROKER`, and it never
leaves the process, so it is secure.

### MQTT 5

_Vectors: `mqttPublishBounds`, `mqttAcknowledgementCodes`, `mqttFirstBytes`, `mqttMalformed`, `mqttConnect`, `brokerTargets`._

15.25. A broker of MQTT 5.0
([OASIS MQTT 5.0](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)) carries a
participant's link over TCP, over TLS, or over a WebSocket whose subprotocol is `mqtt`
([MQTT 5.0 §6](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html);
[RFC 6455 §1.9](https://www.rfc-editor.org/rfc/rfc6455#section-1.9)); no other version of MQTT
carries one. Over a WebSocket, a participant sends each message to its broker as one binary frame,
never fragmented ([RFC 6455 §5.4](https://www.rfc-editor.org/rfc/rfc6455#section-5.4)), whatever
packets it holds ([MQTT 5.0 §6](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)).
It reads the bytes of each binary message its broker sends, in their order, as one stream of
packets as its frames come, a packet across messages or across a message's fragments read whole
and several in one frame each read, each held to its own Maximum Packet Size alone (section
15.29), with no bound on a message of its own; a message of any other type, an empty one too, closes
its network connection ([MQTT-6.0.0-1], [MQTT-6.0.0-2]) before any of its bytes is read as a packet,
at its first fragment, or once it is whole on a platform that hands one on only so. Its upgrade
offers no extension, and an answer to it that does not name `mqtt` in one field line, byte for byte
(section 15.2), fails its start before its CONNECT goes. A platform that
hands a message on only once it is whole bounds it
([RFC 6455 §10.4](https://www.rfc-editor.org/rfc/rfc6455#section-10.4);
[`docs/support.md`](../docs/support.md), "Differences").
A parcel is the payload of one PUBLISH, and a topic its tokens joined by `/`: an inbox
`<root>/i/<id>`, a server's name `<root>/s/<name>`, a departure `<root>/d/<id>`. A name served in a
group is subscribed as the shared subscription `$share/<name>/<root>/s/<name>`, its share name the
server's name, so that every participant serving it, whatever its side, joins one group. A broker
whose CONNACK says Shared Subscription Available 0, or that answers a shared subscription with
0x9E, offers no group: its adapter refuses one, and a name over it is served by one participant
alone (section 15.18). Its connections' handles' type is `MQTT` (section 15.1).

15.26. A participant's link is one network connection. Its CONNECT carries Protocol Version 5; Clean
Start 1 and a Session Expiry Interval of 0, left out as its default, so that its broker keeps no
session past it and each link is a new incarnation (section 15.21); its participant's id as its
Client Identifier, whatever its URL's query names; the deployment's authentication, a User Name, the
id, with its password as its Password, or without one where its adapter is given neither a password
nor a TLS client certificate, or none where its client certificate authenticates it; a Receive
Maximum of 65,535; a Topic Alias Maximum of 0, left out as its default, so that its broker sends no
alias; its `maximumPacketSize` as its Maximum Packet Size; its `keepAlive`, in whole seconds rounded
up, as its Keep Alive. Where its adapter leaves a will, the will is its participant's GONE to its
departure, of QoS 1, RETAIN 0 and a Will Delay Interval of 0, left out as its default, so that its
broker publishes it as it sees the link close without a clean end, a takeover by another link of its
Client Identifier among them. What its CONNECT carries for one fixture is the group `mqttConnect` of
`spec/vectors.json`. A link is established once its CONNACK's Reason Code is 0x00, its Session
Present 0 and its Maximum QoS not 0, as that CONNACK is read, its packets judged in the order they
came ([MQTT 5.0 §4.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). A CONNACK
of any other Reason Code, of Session Present 1 or of Maximum QoS 0 fails its start whatever comes
after it, as does no CONNACK within `connectTimeout` of its start, and its adapter hands on and
acknowledges nothing past such a CONNACK. A start also fails on a first packet its client reads that
is no CONNACK ([MQTT-3.2.0-1]), once it came whole: a DISCONNECT is named by its Reason Code, any
other as another packet, its body not judged. A CONNACK whose reserved flags are not 0
([MQTT-3.2.2-1]) is a packet its client cannot read (section 15.29), whatever its Session Present
and its Reason Code. Under Clean Start 1 its broker keeps no session for it, and a client without a
session closes its network connection on a Session Present of 1 ([MQTT-3.2.2-4], [MQTT 5.0
§3.2.2.1.1](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). A start that fails
once its network connection opened closes it. At a Session Present of 1 under Clean Start 1, a
Protocol Error ([MQTT-3.2.2-2]), it sends a DISCONNECT of 0x82 before it closes ([MQTT 5.0
§4.13.1](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)), its failure told at
once. Any other start that fails sends no DISCONNECT ([`docs/support.md`](../docs/support.md),
"Leveled down"). Once established, a link that ends other than by its stop is lost, its down told
once, before or after its start settles, and its start succeeds all the same; its stop ends it as it
ends any link established. What came with its CONNACK in one read is handled before its participant
asks anything over it, so a DISCONNECT there loses the link before its inbox is asked (section
15.21). A subscription or a publication its application gives up once its packet
may have gone and before its outcome came, a SUBSCRIBE or a PUBLISH of QoS 1 sent, or a PUBLISH of
QoS 0 not yet written (section 15.28), loses its link, no DISCONNECT, since what was asked may take
effect yet, and what else that link awaits fails with it; a publication given up while it waits on
the Receive Maximum leaves unsent, its link kept. Its password is one its adapter is given, or one a
provider it is given answers, asked anew at each link's start, outside its application's call to
start, before its network connection opens, under that start's signal and its stop, and within the
same `connectTimeout`: an ask that outlives it, or that a stop meets, fails that start whether or
not its provider hears its signal, a later answer serving nothing, and its provider's signal is
aborted once that start ends, linked or not. A password is UTF-8 text, never empty and holding no
NUL ([`docs/support.md`](../docs/support.md), "Leveled down"): its adapter is refused as it is built
given one that is not, a password and a provider both, or either beside a TLS client certificate,
and its start fails on a provider's answer that is not. Its password crosses off the machine under
TLS, or over a leg its application says is secured elsewhere ([RFC 4616
§5](https://www.rfc-editor.org/rfc/rfc4616#section-5)): its adapter is refused as it is built given
a password or a provider over `mqtt` or `ws` to a host off the loopback, judged as section 13.4
judges a client's URL, after its password's other refusals and its host's, unless its application
says that its leg is secured elsewhere. Its application says so where TLS terminates before its
broker, or where a tunnel or a network keeps what crosses its leg confidential ([MQTT 5.0
§5.4.12.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). That word lifts this
refusal alone: its leg stays secure or in the clear as its URL says (sections 13.4, 15.22). A host
on the loopback is judged as section 13.4 judges it, with that section's residual over a dialer the
client does not own (item 2). Its URL holds no user information, since its User Name is its id and
its Password its own. Its adapter is refused as it is built, before its scheme is judged and in
words that name nothing of its URL, given a URL whose text holds an `@` in either of two spans, its
tabs and line breaks removed as the [URL
Standard](https://url.spec.whatwg.org/#concept-basic-url-parser) removes them. The first follows its
first `:`, or is the whole text where it holds none. The second follows its scheme ([RFC 3986
§3.1](https://www.rfc-editor.org/rfc/rfc3986#section-3.1)) where the text opens with one once its
leading C0 controls, spaces, U+00A0 and U+FEFF are set aside, and opens the text otherwise, so that
`//user@host` is read as the network-path reference of [RFC 3986
§4.2](https://www.rfc-editor.org/rfc/rfc3986#section-4.2). Each span starts past the run of `/` and
`\` that opens it and ends before the next `/`, `?` or `#`. Its Keep Alive in force is the shorter
of its CONNECT's Keep Alive and its CONNACK's Server Keep Alive, its CONNECT's where its CONNACK
names none or 0: a client may send a PINGREQ at any time, and one that sends within the shorter
never passes the Server Keep Alive it uses ([MQTT-3.1.2-21], [MQTT-3.2.2-21], [MQTT 5.0
§3.1.2.10](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). It sends a packet
within each Keep Alive in force, a PINGREQ once nothing else went for that long, counted from the
last packet it wrote whole to its network connection, its CONNECT first, whatever it reads
([MQTT-3.1.2-20]), so that packets waiting behind a write its broker does not read keep no link. A PINGRESP alone answers a
PINGREQ, and one whose PINGRESP has not come within half the Keep Alive in force loses its link, no
DISCONNECT, its will going. One side's library dates both from some of what it reads
([`docs/support.md`](../docs/support.md), "Differences"). Its broker counts its link lost silent for half again as long as the Server Keep Alive its
CONNACK names, or as its CONNECT's Keep Alive where it names none, and counts nothing under a Server
Keep Alive of 0 ([MQTT-3.1.2-22], [MQTT-3.2.2-22]): its will then goes on no silence, and its peers
find it gone by their heartbeat (section 15.21). A participant's stop takes no new publication; once
what it was handed has gone, each PUBACK come, it sends an UNSUBSCRIBE for each filter its link
asked or holds, its inbox, its names and its peers' departures, one whose SUBSCRIBE went with no
SUBACK yet among them, all at once, and awaits their UNSUBACKs together, then the settle of each
message it handed on, what it was handed, those UNSUBACKs and those settles within one
`connectTimeout` of its call. The PUBACK of each of those settles goes before its DISCONNECT
([MQTT-4.3.2-4], [MQTT-4.5.0-2]), as its broker completes what it began to deliver
([MQTT-3.10.4-3]). A link's PUBACKs go in the order its messages came ([MQTT-4.6.0-2]): one its
application has not settled holds back those of the messages behind it. One still unsettled at that
bound never has its PUBACK, and those of the messages settled behind it go before that DISCONNECT, in
that order. What it hands on meanwhile it waits for too, so a broker that keeps sending holds
its stop to that bound. It then ends its link with a DISCONNECT of Reason Code 0x00, within a
`connectTimeout` of its own, so that no will goes, an UNSUBACK that refuses, or none within that
time, ending it all the same. Its stop settles within two `connectTimeout`s of its call. A link lost
before that DISCONNECT is written ends its stop at once. Where its stop still awaits a SUBACK or a
PUBACK and has not asked that DISCONNECT, its down is told first, what the link awaits then fails
with that loss, and its stop settles last (section 15.24). Anywhere else no down is told, what the
link still awaits fails as stopped, and its stop settles last too. A DISCONNECT not begun by then
never goes ([`docs/support.md`](../docs/support.md), "Differences"). Its stop waits for no UNSUBACK
its application awaits. One read before its DISCONNECT is asked lets that subscription go or refuses
it (section 15.27; [`docs/support.md`](../docs/support.md), "Differences"). Without one, the
unsubscription fails at its own `connectTimeout` or as its link ends, whichever comes first. A stop
asked again while it is under way settles with it. The stop of a link that is down sends nothing.
A DISCONNECT its broker sends of Reason Code 0x8E is its link taken over (section 15.21); any other
end of its network connection, over a WebSocket its broker's close among them, is its link lost.
A DISCONNECT its broker sends ends its link once it came whole, by its Reason Code alone, 0x00 where it holds
none, whatever else it carries, whether or not its broker closes behind it ([MQTT 5.0
§3.14.4](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). A message its
application has not settled holds none of that back, and nothing after that DISCONNECT is handed on
or acknowledged. Read before its stop's own DISCONNECT is written, it ends that stop at once, as
any other loss does. Nothing of a link reaches another: no library reconnects it, subscribes again
for it, holds what it publishes while it is down, or keeps its aliases, and what is asked of a link
that is down is refused at once.

Nothing it reads once its DISCONNECT is asked is handed on or acknowledged, and a message its
participant settles after then is not acknowledged. Its acknowledgements already under way go first,
then its DISCONNECT, after which it sends no other MQTT packet ([MQTT-3.14.4-1]). Leaving such a
message unacknowledged departs from [MQTT-4.5.0-2], which asks a client to acknowledge each PUBLISH
it receives: a PUBACK would end it unread, while without one it ends with its session, and its
broker SHOULD hand a message of a shared subscription to another member of its group
([MQTT 5.0 §4.8.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). From the
moment its DISCONNECT is asked, it begins no PINGREQ and its Keep Alive loses no link: the bounds of
its stop hold that wait. Once its DISCONNECT is written, it drops what it reads, a packet it cannot
read among it, and reads on to its broker's end ([`docs/support.md`](../docs/support.md),
"Differences").

Over a WebSocket, it sends one close once its 101 was read. An upgrade its adapter refuses at its
answer opens no WebSocket and has no close, but in a page whose browser opened it. Its stop sends it
after its DISCONNECT,
with status code 1000 ([RFC 6455 §7.4.1](https://www.rfc-editor.org/rfc/rfc6455#section-7.4.1)), and
so does every other end it makes: a start that fails, a link lost on what it read or on its Keep
Alive, a subscription or a publication given up once its packet may have gone, and a DISCONNECT from
its broker. A close its broker sends first it answers with the same status code and reason, or with
1000 where that close has none or where its stop asked its DISCONNECT first, once the frame it is
writing is written ([RFC 6455 §5.5.1](https://www.rfc-editor.org/rfc/rfc6455#section-5.5.1)). From
the moment its link is lost, before its down is told, it starts no data frame: the frame it is
writing goes whole, then its close, and a packet it never began to write fails with the link. A code
outside 1000 to 1003, 1007 to 1014 and 3000 to 4999, or a reason that is no UTF-8, is answered as
its platform answers it. A read or a write that fails, or a frame RFC 6455 refuses, ends its
connection as its platform ends it
([RFC 6455 §7.1.7](https://www.rfc-editor.org/rfc/rfc6455#section-7.1.7)), and so does a stop whose
DISCONNECT is still unwritten when its `connectTimeout` runs out. Once its close has gone, it reads
on to its broker's close and its broker's end of the TCP connection, handing nothing on, and ends
its own writing first where its platform lets it
([RFC 6455 §7.1.1](https://www.rfc-editor.org/rfc/rfc6455#section-7.1.1)). A ping read between its close
and its broker's is answered as section 15.3 says. That wait, with the frame
it is writing before its close, lasts at most 5 seconds from its link's loss or its start's failure,
or, at its stop, from the moment its DISCONNECT is written, a bound no option changes. Past it, its
connection ends all the same, with no close where that frame is still unwritten. Its stop, its
DISCONNECT written, settles when that wait ends, or once its DISCONNECT's `connectTimeout` runs out,
no down told. At its other ends, a link's down and a start's failure are told at once. A page's
`WebSocket` closes as its browser does ([`docs/support.md`](../docs/support.md), "Differences").

Over TCP, its stop ends its own writing once its DISCONNECT is written, under TLS its `close_notify`
first ([RFC 8446 §6.1](https://www.rfc-editor.org/rfc/rfc8446#section-6.1)), then reads on to its
broker's end of the connection, handing nothing on and acknowledging nothing, so that what its
broker sends meanwhile does not reset the connection and drop what it wrote ([RFC 9293
§3.6.1](https://www.rfc-editor.org/rfc/rfc9293#section-3.6.1)). That wait lasts at most 5 seconds
from the moment its DISCONNECT is written, as over a WebSocket; past it, its connection ends all the
same. Its stop settles when that wait ends, or once its DISCONNECT's `connectTimeout` runs out, its
connection then ended at once, no down told. A start that fails at a Session Present of 1 ends its
connection the same way behind its DISCONNECT, at most 5 seconds from its failure, which a stop
asked meanwhile neither awaits nor shortens. Every other end closes its connection at once, asking
for no reset, so that its broker can still read what was written, and
writes nothing it had not begun to write, no `close_notify` among it: a lost link's down is told as
it is lost, at its stop only where that stop awaits a SUBACK or a PUBACK as said above, and a
start's failure as it fails. A link whose TLS sends no
`close_notify` at its end of writing ends it without one ([`docs/support.md`](../docs/support.md),
"Differences").

Its adapter is refused as it is built given an id that is no token (section 15.16). It judges its
options as it is built in this order, refused by the first that fails: its `keepAlive`, its
`connectTimeout`, its id and its `maximumPacketSize`; its URL; its `tls`, against its scheme and
then itself (section 15.39); its password and its provider, as above; then its password in the
clear. Its URL is judged by its text first: the user information above, then its form. Once its
tabs and line breaks are removed and its leading and trailing C0 controls and spaces set aside,
as the URL Standard's basic URL parser does, its text opens with a scheme followed by `://`
([RFC 3986 §3](https://www.rfc-editor.org/rfc/rfc3986#section-3)), holds no `\`, and has a
non-empty authority; after an IP literal comes its port or nothing
([RFC 3986 §3.2.2](https://www.rfc-editor.org/rfc/rfc3986#section-3.2.2)); its port, where it names
one, is ASCII digits naming 1 to 65,535
([RFC 3986 §3.2.3](https://www.rfc-editor.org/rfc/rfc3986#section-3.2.3)); a colon with no port
names none, and a URL that names none takes its scheme's default port
([RFC 3986 §6.2.3](https://www.rfc-editor.org/rfc/rfc3986#section-6.2.3)): 1883 for `mqtt` and 8883
for `mqtts` ([MQTT 5.0 §4.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)), 80
for `ws` and 443 for `wss` ([RFC 6455 §3](https://www.rfc-editor.org/rfc/rfc6455#section-3)). Then
its scheme, and its host read once as section 13.4 reads a client's. No refusal of its URL names
anything of it, nor carries a reading of it as its cause.

Over a WebSocket, its upgrade's target is written from that text, past its authority and up to its
first `#`, in the grammar of [RFC 3986 §3.3](https://www.rfc-editor.org/rfc/rfc3986#section-3.3) and
[§3.4](https://www.rfc-editor.org/rfc/rfc3986#section-3.4). Its path, up to the first `?`, is written
as section 15.40 writes a `pathname`, an empty one as `/`. A `%00` in it goes as it is written, since
what a path may hold is its broker's to say. Its query follows its `?`. A lone surrogate in it is
written as U+FFFD, then each code point of the
[special-query percent-encode set](https://url.spec.whatwg.org/#special-query-percent-encode-set) as
the percent-encoding of its UTF-8 octets, in upper case: the C0 controls, the space, `"`, `#`, `'`,
`<`, `>`, and every code point past `~`. `[`, `]`, `^`, `` ` ``, `{`, `|`, `}` and a `%` that opens
no escape are percent-encoded as well, since RFC 3986 §3.4 has none of them. An escape is kept as
given, in its path and in its query, and so is a `?` with nothing after it
([RFC 3986 §6.2.3](https://www.rfc-editor.org/rfc/rfc3986#section-6.2.3)).

15.27. A participant subscribes each topic in a SUBSCRIBE of its own, at QoS 1, No Local 0, Retain
As Published 0 and Retain Handling 2, with no Subscription Identifier. A subscription is held once
its SUBACK's Reason Code is 0x01, Granted QoS 1; it is refused on 0x00 or 0x02, Granted QoS 0 or 2,
its filter kept for its stop, and on any code of 0x80 or more, whether or not SUBACK's table names
it
([MQTT 5.0 §2.4, §3.9.3, §4.13.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)).
A SUBACK is judged as it is read, before any packet behind it. A DISCONNECT of 0x87, Not authorized,
says that its broker refused a request of the link, and names none
([MQTT 5.0 §3.14.2.1](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)).
It refuses each subscription whose SUBACK has not come, before the link is told lost, unless it may
refuse something else: a publication sent before the first of their SUBSCRIBEs, of QoS 1 whose
PUBACK has not come or of QoS 0, or the request that the last PUBACK, SUBACK or UNSUBACK read
refused by 0x87, which that DISCONNECT then says again. A publication sent behind that SUBSCRIBE
leaves no such doubt: a participant requires of its broker that it answer a SUBSCRIBE before it ends
the link for a packet sent behind it, which MQTT 5.0 does not state. An acknowledgement of another
code answers its request and leaves no such doubt either; a PUBACK that leaves its Reason Code out
says 0x00
([MQTT 5.0 §3.4.2.1](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). Where it may
refuse something else, that DISCONNECT is a loss as any other, and refuses no subscription. Read at
its participant's stop, it refuses none either: each such subscription fails with its link
(section 15.26).
A SUBACK says a subscription is installed. Of a filter that matches a name's topic it also says
that its subscriber may read every name whose topic it matches; of any other it says nothing of what
its broker's access control delivers (section 15.31). An UNSUBSCRIBE names one filter,
the one its SUBSCRIBE named, whether or not its SUBACK came, and goes at once, never behind that
SUBACK. A participant requires of its broker that it read a link's packets in their order, so that
the subscription that UNSUBSCRIBE meets is removed all the same: MQTT 5.0 orders a link's bytes and
has a matching subscription deleted, but states no order of processing
([MQTT 5.0 §4.2, §3.10.4](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). A
broker that answered that UNSUBSCRIBE first would keep the subscription its SUBACK then grants until
the link ends, its session ending with it
([MQTT 5.0 §3.1.2.11.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). A
subscription is let go once its UNSUBACK came with a Reason Code of 0x00 or 0x11, No subscription
existed, and refused on any code of 0x80 or more
([MQTT 5.0 §3.11.3](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)); one whose
UNSUBACK has not come within `connectTimeout` of its UNSUBSCRIBE fails, its link kept so that no
will goes, and its filter kept for its stop unless that UNSUBACK comes later and lets it go (section
15.26). A subscription whose SUBACK has not come within `connectTimeout` of its SUBSCRIBE fails, its
link kept so that no will goes ([MQTT-3.8.4-1]). Its UNSUBSCRIBE goes at once, as one asked before
that SUBACK does, and its request is kept, so that a SUBACK that comes later is read and holds
nothing; where that UNSUBSCRIBE fails too, its filter is kept for its stop, and a SUBACK that grants
it leaves its broker routing that filter until the link ends. A request whose answer has not come
keeps its Packet Identifier taken until that answer comes or the link ends, and a request that finds
none free fails
([MQTT 5.0 §2.2.1](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)); one side's
library chooses its identifiers itself and gives one again 65,535 requests later
([`docs/support.md`](../docs/support.md), "Differences"). Any other SUBACK or UNSUBACK is section
15.29's.

15.28. A participant publishes each parcel in a PUBLISH of QoS 1 where its adapter delivers at least
once, of QoS 0 where at most once, never of QoS 2; of RETAIN 0; with no Topic Alias, Response Topic,
Correlation Data, User Property, Subscription Identifier, Payload Format Indicator or Content Type;
and with a Message Expiry Interval on an OPEN and on a DATA that carries a credential alone, the
life sections 15.18 and 15.22 give each, in whole seconds rounded up, 1 at least. It holds at most
its CONNACK's Receive Maximum, 65,535 where it names none, of its PUBLISH packets of QoS 1
unacknowledged, later ones waiting in their order, and delays no other packet for them
([MQTT 5.0 §4.9](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). A PUBLISH of
QoS 1 is taken once its PUBACK came with a Reason Code of 0x00, or with none; 0x10, No matching
subscribers, says no subscriber takes it; any code of 0x80 or more refuses it, whether or not
PUBACK's table names it
([MQTT 5.0 §2.4, §3.4.2.1, §4.13.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html));
any other PUBACK is section 15.29's. A PUBLISH of QoS 0 is taken once it is written to its network
connection, whatever its broker then reads of it, and stays unsettled until its fate is known, at
its stop too: taken as it is written, failed where its link ends first. One that fails was never
written whole, but the one its link was writing as it ended, which its broker may still read. A
publication whose packet, counted as section
15.30 counts it, would pass its CONNACK's Maximum Packet Size is refused as it is asked, and never
sent.

15.29. A participant acknowledges a PUBLISH of QoS 1 with a PUBACK of Reason Code 0x00 once its core
took its parcel (section 15.19), never with one of 0x80 or more. One handed on as its link ends may
go unacknowledged, and which do is each side's ([`docs/support.md`](../docs/support.md),
"Differences"): its broker keeps no session to send it again to that participant ([MQTT 5.0
§4.4](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)), and section 15.26 says what
becomes of one of a group. It drops in silence, and
acknowledges, a PUBLISH whose RETAIN is 1. It asks for no message of QoS 2 (section 15.27). One that
comes all the same it drops in silence too, its link kept, and completes its exchange: a PUBREC of
Reason Code 0x00 answers its PUBLISH, and a PUBCOMP of 0x00 its PUBREL ([MQTT 5.0
§4.3.3](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). A packet past its own
Maximum Packet Size, counted from its fixed header's Remaining Length as section 15.30 counts one,
is a Protocol Error
([MQTT 5.0 §3.1.2.11.4, §4.13.1](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html));
so is a PUBACK, a SUBACK or an UNSUBACK of a Reason Code under 0x80 that its packet's table does not
name, the tables `mqttAcknowledgementCodes` holds ([MQTT-3.4.2-1], [MQTT-3.9.3-2], [MQTT-3.11.3-2]),
and a SUBACK or an UNSUBACK whose count of Reason Codes is not one, its SUBSCRIBE's or its
UNSUBSCRIBE's one filter ([MQTT-3.8.4-6], [MQTT-3.11.3-2]), whether or not a request of its link
awaits it. A packet whose first byte, its type and its flags, is not one the group `mqttFirstBytes`
of `spec/vectors.json` has a client read, an AUTH among them, is a Malformed Packet or a Protocol
Error ([MQTT-2.1.3-1], [MQTT-3.3.1-2], [MQTT-3.3.1-4], [MQTT-4.12.0-6], [MQTT 5.0
§2.1.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)), judged as that byte is
read. A packet too short for its Packet Identifier, or of a Packet Identifier of 0, is a Malformed
Packet: a server gives each PUBLISH of QoS 1 or 2 one that is not 0 ([MQTT-2.2.1-4]), and an
acknowledgement carries that of the packet it answers ([MQTT-2.2.1-5], [MQTT-2.2.1-6]).
`mqttMalformed` of `spec/vectors.json` holds such packets. Any other packet its client cannot read
is a Malformed Packet or a Protocol Error that client finds
([MQTT 5.0 §4.13.1](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)).
On each it first handles every packet it read whole before that one, in their order, a message among
them handed on, whatever read brought them. It then closes its network connection, reading nothing
more of it, one past its bound as it reads
that length, over a WebSocket as the bytes that hold it come, or once its message is whole on a
platform that hands one on only so (section 15.25), before the packet's body comes: its link lost
where it was established, its participant's stop letting its names go among it (section 15.21), what
that link awaits failed with it, the acknowledged request among it, never refused nor taken; its
start failed where no CONNACK had established it (section 15.26); its stop ended where it stopped,
its down told as section 15.26 says, while its DISCONNECT is unwritten; read once that is written,
the packet is dropped and ends nothing (section 15.26). It sends no DISCONNECT before it closes, at
its stop no more than at any other time ([`docs/support.md`](../docs/support.md), "Leveled down"),
and its broker publishes its will.

15.30. A PUBLISH of N bytes of payload to a topic of T bytes in UTF-8 counts S = 1 + v(R) + R bytes,
where R = 2 + T + Q + v(P) + P + N, Q is 2 at QoS 1 and 0 at QoS 0, P is 5 with a Message Expiry
Interval and 0 without, and v(n), the bytes of a Variable Byte Integer, is 1 under 128, 2 under
16,384, 3 under 2,097,152 and 4 otherwise
([MQTT 5.0 §2.1.4, §3.3.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). The
largest payload a message to a topic carries within a Maximum Packet Size is the largest N whose S
is within it and whose R is at most 268,435,455, counted with a Message Expiry Interval whatever the
message. A participant's receive bound (section 15.18) is the largest payload of a message to its
inbox within its own Maximum Packet Size; what its adapter publishes to a topic is held within its
CONNACK's, or within 268,435,460 bytes where its CONNACK names none. Under its default
`maximumPacketSize`, an inbox `bead/i/server` takes a payload of 16,777,188 bytes; under a Maximum
Packet Size of 4,096, a message to `bead/i/peer` carries 4,072.

| Bound               | By default | Bounds                                                                                                                                                                                                                                                                                                                                                             |
| ------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maximumPacketSize` | 16,777,216 | its CONNECT's Maximum Packet Size, the largest packet its broker sends it                                                                                                                                                                                                                                                                                          |
| `keepAlive`         | 30 s       | its CONNECT's Keep Alive, 1 to 65,535 seconds, which a shorter Server Keep Alive replaces (section 15.26): its broker counts its link lost silent for half again as long where its CONNACK names no Server Keep Alive                                                                                                                                              |
| `connectTimeout`    | 30 s       | how long its start waits for its password, where it asks its provider, and its CONNACK; a subscription, for its SUBACK; a subscription let go, for its UNSUBACK; and its stop, for what it was handed, its UNSUBACKs and the settle of what it handed on, then for its DISCONNECT and its close: its closing handshake over a WebSocket, its broker's end over TCP |

Neither `keepAlive` nor `connectTimeout` is ever without end or 0, and a `keepAlive` past 65,535
seconds is refused.

15.31. A deployment's broker authenticates each participant's link, by a User Name and a Password or
by a TLS client certificate, and MUST tie its Client Identifier to the identity it authenticated, so
that no participant links as another, takes its link over and has its broker publish its will; it
takes ids past the 1 to 23 characters of `0-9 a-z A-Z` every broker of MQTT 5.0 takes. Its access
control, by that id, lets a participant alone read its inbox and its will alone write its
departure; lets every participant write any inbox and read any departure; lets subscribe a server's
name, by its topic `<root>/s/<name>` and by its shared subscription `$share/<name>/<root>/s/<name>`
(section 15.25), and read it, only the participants its server's application runs; and lets write
it only its clients. It MUST judge, as the SUBSCRIBE asks it, every subscription whose Topic Filter,
a shared subscription's `$share/<ShareName>/` aside, matches a name's topic: one from a link it does
not let read every name whose topic that filter matches is refused, its SUBACK's Reason Code 0x87
Not authorized or another of 0x80 or more, and installs nothing
([MQTT 5.0 §3.9.3](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). A check made
only as it delivers does not hold it: its broker hands each message of a shared subscription to the
one member it picks
([MQTT 5.0 §4.8.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)), and a member
whose read it then denies drops that OPEN, its PUBACK 0x00, while its client's connect waits its
time (section 15.15). A server's participant so refused holds no subscription to its name (section
15.27), and its server does not start. A deployment's broker SHOULD keep the link as it refuses a
subscription or a publication, the SUBACK or the PUBACK carrying its refusal: one that ends the link
ends with it every connection its participant holds over it, and does so again at each link that
asks a name it still refuses. An OPEN to a name that no link reading it subscribes finds no
subscriber, PUBACK 0x10 (section 15.28). A publication to any other topic whose every subscriber its
access control forbids is taken all the same, its PUBACK 0x00. A broker that judges such a
subscription only as it delivers installs one its subscriber may not read: a client that subscribes
`<root>/i/#` makes every publication to an inbox taken, so a "no subscriber" from it proves no inbox
gone, and a half-open connection to an id nobody reads waits for its place to be taken (section
15.18) or for its `acceptTimeout`. A server's participant's queues in its broker are
lifted, or hold
`maximumConnections` × `maximumUnsentBytes` at least: a queue that overruns drops, and loses
connections by their gaps (section 15.19). Its receive maximum toward a server's participant bounds
what that participant publishes a round trip (section 15.28), and is sized for it. It keeps in
flight toward a server's participant up to the Receive Maximum that participant sends (section
15.26), so that each OPEN it matched to a name before the participant let it go reaches the
participant before its UNSUBACK (section 15.21). No participant
writes a retained message and none reaches one: one left on a Bead topic is the deployment's to
clear, and a broker that serves Bead alone MAY refuse them. A broker that persists what it holds may
keep at rest, for its life, a credential a DATA carries (section 15.22).

### AMQP 1.0 on RabbitMQ 4

_Vectors: `amqpMessages`, `amqpPublishBounds`._

15.32. A broker of AMQP 1.0
([OASIS AMQP 1.0](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-overview-v1.0-os.html))
that is RabbitMQ 4 carries a participant's link over TCP or over TLS; no other version of AMQP
carries one, and its management, its addresses and its permissions are RabbitMQ 4's. A parcel is
the Data section of one message, and a topic its tokens joined by `.`: an inbox `<root>.i.<id>`, a
server's name `<root>.s.<name>`. A participant reads a topic from the queue of its name, at the
address `/queues/<topic>`, and writes one through the topic exchange named its root, at
`/exchanges/<root>/<topic>`
([RabbitMQ 4, AMQP 1.0 addresses v2](https://www.rabbitmq.com/docs/amqp#address-v2)). A server's
name is its queue, and every participant serving it, alone or in a group, whatever its side,
consumes it, its broker handing each message to one. Its adapter leaves no will and writes no
departure. Its connections' handles' type is `AMQP` (section 15.1).

15.33. A participant's link is one network connection, opened anew each time it links. Its OPEN
carries its id as its container-id, `vhost:` and its virtual host as its hostname where it is given
one, and its `idleTimeout` as its idle-time-out; it counts its link lost once nothing came for twice
that ([AMQP 1.0 §2.4.5](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-transport-v1.0-os.html#doc-doc-idle-time-out)).
Its SASL is PLAIN, its id the user, with its password, or EXTERNAL where its TLS client certificate
authenticates it, and never ANONYMOUS: its adapter is refused as it is built given neither a
password nor a client certificate, since PLAIN's password is one octet at least
([RFC 4616 §2](https://www.rfc-editor.org/rfc/rfc4616#section-2)). Its SASL init carries as its
hostname the host its URL names as section 13.4 reads it, a domain without its final dot and an IP
address without its brackets, in the clear as under TLS. For a domain under TLS that is its server
name, as
[AMQP 1.0 security §5.3.3.2](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-security-v1.0-os.html#type-sasl-init)
asks; over `amqp` it is the same name, since `localhost.` and `localhost` name one domain
([RFC 1034 §3.1](https://www.rfc-editor.org/rfc/rfc1034#section-3.1)). Its password is given or
asked, and refused, as an MQTT 5 link's is (section 15.26), asked before its connection opens and
within the `connectTimeout` that bounds its start. PLAIN carries its password in the clear unless
something beneath it keeps it confidential
([RFC 4616 §5](https://www.rfc-editor.org/rfc/rfc4616#section-5)): its adapter is refused as it is
built given a password or a provider over `amqp` to a host off the loopback, unless its application
says that its leg is secured elsewhere, as section 15.26 says. Its URL holds no user information, as
section 15.26 says. A URL that names no port takes 5672 for `amqp`
([AMQP 1.0 §2.8.19](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-transport-v1.0-os.html#definition-PORT))
and 5671 for `amqps`
([AMQP 1.0 §5.2.1](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-security-v1.0-os.html#doc-tls-alternative-establishment)).
Its adapter judges its options as an MQTT 5 adapter does (section 15.26), its URL's form among them,
its `idleTimeout`, `connectTimeout`, `linkCredit` and `maximumMessageSize` before its id. It refuses
a URL whose text's scheme is `ws` or `wss` in words of their own once its user information is
judged, since no open-source RabbitMQ 4 carries AMQP 1.0 over a WebSocket. It refuses a password or
a provider given beside a client certificate before it refuses an adapter given neither. On it a
participant holds a session for its inbox's receiver, one for each name it serves, holding that
name's receiver, one sending to inboxes and one sending to names, each sending one to the anonymous
terminus
([Anonymous Terminus v1.0](https://docs.oasis-open.org/amqp/anonterm/v1.0/anonterm-v1.0.html)); a
name past what its broker's channel-max leaves is refused, and a start it leaves under four sessions
fails (section 15.34). It declares its inbox through its broker's management on that connection
([Link Pairing v1.0](https://docs.oasis-open.org/amqp/linkpair/v1.0/linkpair-v1.0.html)), so that
it ends with it: a queue of its name, exclusive, classic and not durable, declared once answered 200
or 201, then bound to its root's exchange by its own name, once answered 204. Any other answer, or
the end of its management's links, of their session or of its connection meanwhile, fails its
start and closes its connection, its inbox ending with it; while another connection of its id holds
the inbox, its broker answers 400, so that the earlier link keeps the id, and its participant's
reconnection tries again. A link is established once its OPEN came and its inbox's receiver
attached. An inbox whose session or receiver its broker ends before that is refused (section 15.34),
and so is one whose management's session, or a link of it, its broker ends as it is asked: RabbitMQ
ends that session on a request its permissions refuse.
From then on, the end of its connection that it did not ask, or of that session or receiver, is its
link lost: it closes its connection, and its inbox is never attached again in place, since a
receiver detached hands its unsettled messages back on the same connection. An inbox asked again
while its link is up, once it was let go, is refused as the first one is. Not held, refused or given
up, it ends that link, whose loss is told behind its refusal (section 15.24). A name's receiver its
broker ends is attached again once, on a session of its own, within `connectTimeout`, and never
during its participant's stop; that refused, not answered within it, or the name lost again on the
same link, is its link lost. While its receiver is attached again, the name is held: a subscription
to it is held at once, and its unsubscription, or its participant's stop, lets it go at once, since
nothing of it was handed on. Its session is then ended whether or not its ATTACH was answered, and
its
receiver is never given credit, an ATTACH answered after that END included: a session that sent
its END sends nothing more (AMQP 1.0 §2.5.5,
[end](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-transport-v1.0-os.html#type-end)).
A sending session that ends, or whose sender its broker detaches, which its adapter then ends,
refuses each publication it held, its link kept, and the next publication begins another. A link of
its own, its management's or a sending one, whose ATTACH is answered with no terminus of its own, no
target to a sender and no source to a receiver, is refused, its DETACH to follow, and nothing is
sent on it (AMQP 1.0 §2.6.3,
[attach](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-transport-v1.0-os.html#type-attach)):
a sending link refused as it starts fails its start, and one begun later refuses each publication
it held, its link kept. A participant's stop, within one `connectTimeout` of its call, takes no new
publication; once what it was handed has gone, each outcome come, it deletes its inbox through its
broker's management, as its inbox is let go (section 15.34), so that a message to it finds no
subscriber, then detaches its receivers and closes its connection with no error; each publication
of its own without an outcome, sent or waiting for credit or for its session, and each subscription
awaiting its ATTACH fail with its stop, none of them a no subscriber, which `released` alone tells
(section 15.35). A stop asked again while it is under way settles with it, and a start asked until
then is refused. Once its link ended, its connection ends at its broker's CLOSE, 5 seconds later at
most, and at once where its broker never sent its OPEN
([AMQP 1.0 §2.4.3](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-transport-v1.0-os.html#section-connections)).
No link of an id takes another over. Nothing of a link reaches another: no library reconnects it,
recovers it, or holds what it publishes while it is down, and what is asked of a link that is down is
refused at once.

15.34. A participant subscribes a topic by a receiver of its queue, on the session 15.33 gives it,
its sender settle mode unsettled where its adapter delivers at least once and settled where at most
once, its receiver settle mode first, no max-message-size, and its credit its own
([AMQP 1.0 §2.6.7](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-transport-v1.0-os.html#doc-flow-control)):
its inbox's receiver `linkCredit` as it attaches and a name's 1, each one more as each message is
settled, so that a name's queue hands each of its members one OPEN at a time, the others waiting
there for whichever member reads next, as RabbitMQ's fair dispatch at a prefetch of 1 does
([RabbitMQ 4, consumer prefetch](https://www.rabbitmq.com/docs/consumer-prefetch)). A subscription
is held once its ATTACH named its source, and refused when its ATTACH names none and a DETACH
follows it, or when its broker ends its session: a name its broker's access control denies ends that
name's session alone. A subscription not held within `connectTimeout` of its asking, its session not
begun or its ATTACH not answered by then, fails as a refusal does, its link kept. Its session is
ended then, or once it begins where its BEGIN had not come, and its receiver is never given credit,
an ATTACH answered after that END included (section 15.33; AMQP 1.0 §2.5.5). Without credit its
broker sends it nothing (AMQP 1.0 §2.6.7), whatever it does with that receiver once the session
ended. Each session of its link counts against channel-max from its BEGIN until its broker's END
came or the link ended, since its library frees its channel only then, and none begins past it (AMQP
1.0 §2.7.1). One channel is its management's alone, one session of it at a time, the next begun once
the last one's END came, within the bound of what it asks. A name the names held and asked leave no
session, beside that one, its inbox's and its two sending ones, is refused at once (section 15.33).
Any other session that finds no channel free waits for one, those of a kind in the order asked: a
name's receiver attached again first, within the `connectTimeout` that section 15.33 gives it, past
which its link is lost; then a sending session; then a name asked, within the `connectTimeout` of
its asking, past which it fails naming channel-max. A sending session begun after its adapter's
start has its sender attached within one `connectTimeout` of its asking, its channel, its BEGIN and
its ATTACH's answer awaited, past which its link is lost, since its server would go on taking OPENs
and answer none; at its participant's stop, that stop's bound holds it instead. A name let go while
its session waits is let go at once, nothing begun for it. A subscription asked again while it is
under way waits for it, and one asked while its receiver is attached again is held at once (section
15.33). A name is let go once each message its receiver handed on was settled and then its DETACH
came, none handed on after it is asked, all within one `connectTimeout`, past which its link is
lost: a message detached unsettled goes back to its queue, and an OPEN whose connection its server
took and has since closed would be answered anew, its pair gone. A server's stop that asked for that
let-go reports that loss once, by the bound that passed. A name whose receiver is attached again is
let go at once (section 15.33). A name whose subscription is under way as it is let go is never
held: that subscription fails once its ATTACH is answered, or once its bound ended its session, and
the name is let go then, nothing held where that session ended, its receiver given no credit, so
that its broker sends it nothing before its DETACH. If the link ends before that ATTACH is answered,
its let-go fails with it. A held name's let-go fails with the link if it ends before its broker's
DETACH of the receiver or END of its session. An inbox is let go once its broker's management
deleted it, answered within `connectTimeout`, what comes to it meanwhile handed on and credited. A
stop waits for no let-go its application asked. The broker's answer read before the link ends still
lets the name go. Without one, the let-go fails at its own bound or as the link ends, whichever comes
first, and the stop settles after it. Past its bound while its adapter's stop is under way, a let-go
loses no link: that stop's own bound ends it, and what the link was handed to publish still goes
within it.

15.35. A participant publishes each parcel as one message of format 0, unsettled where its adapter
delivers at least once and settled where at most once, within its sender's credit, later ones
waiting in their order: a header only where 15.18 or 15.22 gives the parcel a life, its ttl alone,
that life in whole milliseconds rounded up, 1 at least and 4,294,967,295 at most; properties whose
`to` alone is set; one Data section, the parcel; no other section or field. Each section is a
described list of its fields up to the last set, those before it null, each value in the smallest
of its encodings ([AMQP 1.0 §1.6](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-types-v1.0-os.html#section-encodings)).
A message settled `accepted` is taken; `released`, no subscriber takes it — its exchange routes its
topic to no queue: an inbox its broker ended, or a name no deployment provisioned; `rejected`, or
any other outcome, refuses it
([AMQP 1.0 §3.4](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-messaging-v1.0-os.html#section-delivery-state)).
A publication whose message, counted as section 15.37 counts it, would pass its sender's ATTACH
max-message-size is refused as it is asked, and never sent.

15.36. A participant settles a message `accepted` once its core took its parcel (section 15.19),
and never `released` or `modified`, which its broker answers by handing it again behind later
ones. A message whose body is other than one Data section, or whose payload passes the receive
bound of the topic it came to, is no parcel (section 15.17), and its link is kept.

15.37. A message of N bytes of payload to an address of D bytes in UTF-8 counts
S = L + 10 + D + 3 + w(N) + N bytes, where L is 13 with a life and 0 without, and w(N) is 2 under 256
and 5 otherwise. The largest payload a message to a topic carries within a bound is the largest N,
at most 4,294,967,295, whose S is within it, counted with a life whatever the message. What a
participant publishes to a topic is held within its sender's ATTACH max-message-size, or within
4,294,967,295 bytes where it names none; its receive bound of a topic (section 15.18) is the largest
payload of a message to that topic within its own `maximumMessageSize`. Under its default, an inbox
`bead.i.server` takes a payload of 16,777,156 bytes; under a max-message-size of 4,096, a message to
`bead.i.peer` carries 4,038.

| Bound                | By default | Bounds                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maximumMessageSize` | 16,777,216 | the largest message, as its publisher writes it, whose payload it takes, 1 to 4,294,967,295 bytes: its receive bound                                                                                                                                                                                                                                                                                                                                      |
| `linkCredit`         | 1,000      | the messages its broker may deliver its inbox's receiver before it settles one, 1 to 2,147,483,647                                                                                                                                                                                                                                                                                                                                                        |
| `idleTimeout`        | 30 s       | its OPEN's idle-time-out, 1 ms to 1,073,741,823 ms: it counts its link lost silent for twice it                                                                                                                                                                                                                                                                                                                                                           |
| `connectTimeout`     | 30 s       | how long its start waits for its password, where it asks its provider, its broker's OPEN, its sessions and its inbox; its inbox's deletion, for its answer; a name subscribed, for its session and its ATTACH's answer; a name let go, for what it handed on to be settled and its DETACH; a name attached again, for its session and its ATTACH's answer; a sending session begun after its start, for its session and its ATTACH's answer; and its stop |

None of them is ever without end or 0. An OPEN's `idle-time-out` is a uint of milliseconds
([AMQP 1.0 §2.7.1](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-transport-v1.0-os.html#type-open)),
and `idleTimeout` reaches 1,073,741,823 ms at most, twice it held in a platform's timer, every side
keeping to it ([`docs/support.md`](../docs/support.md), "Leveled down"). A Data section's payload is
a `vbin32` of 4,294,967,295 bytes at most
([AMQP 1.0 §1.6.19](https://docs.oasis-open.org/amqp/core/v1.0/os/amqp-core-types-v1.0-os.html#type-binary)),
and an OPEN names a receive bound on 4 bytes (section 15.17): `maximumMessageSize` reaches
4,294,967,295 at most. A FLOW's `link-credit` is a uint, and `linkCredit` reaches 2,147,483,647 at
most, every side keeping to what one library takes ([`docs/support.md`](../docs/support.md),
"Leveled down").

15.38. A deployment's broker authenticates each participant's link, by a user name and a password
or by a TLS client certificate it maps to a user, and that user is its id. It provisions its root's
topic exchange, and for each server's name a queue of that name bound to it by that name; no
participant declares either. Its permissions, by user: a participant alone configures, writes the
bindings of and reads its inbox; every participant writes its root's exchange and, by its topic
permissions, any inbox; a server's participants alone read its name's queue, and its clients alone
write its name; no participant writes the default exchange, configures another queue or binds
another key. Its topic permissions grant every token's inbox by one pattern,
`^<root>[.]i[.][A-Za-z0-9_-]+$`, never a list of ids, since a write its permissions refuse ends the
session that sent it and refuses each publication that session held (section 15.33). A publication
to a name that no participant consumes waits in its queue for its life,
so a connect to it waits its time (section 15.15). Its queues hold `maximumConnections` ×
`maximumUnsentBytes` at least, or are unbounded: one that drops loses connections by their gaps
(section 15.19), one that rejects ends them (section 15.21). Its max_message_size bounds the largest
message a participant publishes and the largest its library holds, `linkCredit` of them at most on
their way to its inbox's receiver, and is sized for its participants; its
session_max_per_connection bounds the names a participant serves. It ends an inbox once it ends the
connection that held it: at once on a close or a reset, and after three of its heartbeat and its
close for a connection gone silent, which is how long an inbox outlives a process that held it, a
parcel to it taken meanwhile, and how long its id's next link is refused. A broker that writes what
it holds to disk may keep at rest, for its life, a credential a DATA carries (section 15.22).

### A client's TLS

15.39. A client that connects over TLS — `wss`, `https`, a broker's link under TLS — takes from its
application, outside a page, the authorities it judges its server by and a certificate with its key,
each as PEM text ([RFC 7468](https://www.rfc-editor.org/rfc/rfc7468)). The authorities are its trust
anchors, in place of its platform's roots and never added to them
([RFC 5280 §6.1.1](https://www.rfc-editor.org/rfc/rfc5280#section-6.1.1)); given none, its
platform's roots and verifier judge its server. Under either, it takes its server's certificate only
where that certificate names the host its URL names, as section 13.4 reads that host and names it
under TLS, a domain without its final dot: a name in a `dNSName` of its subjectAltName, an address
in an `iPAddress` of it, byte for byte, and never in its subject's common name
([RFC 9525 §6](https://www.rfc-editor.org/rfc/rfc9525#section-6),
[RFC 9110 §4.3.4](https://www.rfc-editor.org/rfc/rfc9110#section-4.3.4)). Under its authorities it
checks no revocation ([RFC 5280 §6.1.3](https://www.rfc-editor.org/rfc/rfc5280#section-6.1.3));
under its platform's roots, revocation is its verifier's. It presents its certificate when its
server asks for one at the handshake
([RFC 8446 §4.3.2](https://www.rfc-editor.org/rfc/rfc8446#section-4.3.2),
[§4.4.2](https://www.rfc-editor.org/rfc/rfc8446#section-4.4.2)), the certificate first, then the
intermediates that certify it, each certifying the one before. Its key is PKCS #8, SEC1 or PKCS #1,
unencrypted. As it is built, a client refuses a certificate without its key, a key without its
certificate or of another certificate, an encrypted key, and authorities, a certificate or a key
that read as none. A handshake its server refuses fails the connect, under TLS 1.3 even once its
first request was written
([RFC 8446 §4.4.2.4](https://www.rfc-editor.org/rfc/rfc8446#section-4.4.2.4)), and so does a
certificate of its server's that it refuses, chained to none of its anchors or naming another host;
over HTTP neither is a connection drawn and then lost, and neither names a status or a refusal,
since a TLS alert is no answer of its server's (section 15.6). A certificate authenticates its
client to what terminates TLS, never a request, whose credential its server's router alone reads
(section 13.4), and it is no bearer credential: a client of a transport holds it in the clear and
uses it on a connect over TLS alone, while a broker's adapter, whose URL and TLS are one, refuses it
as it is built over a URL that is not TLS. A link's password is refused beside its certificate, and
taken beside authorities alone (sections 15.26, 15.33). A page's TLS is its browser's, and its
client takes none.

### A transport's path

_Vectors: `pathnames`, `pathnameRefusals`._

15.40. A transport client's `pathname`, over HTTP and over a WebSocket, and an HTTP transport
server's `pathname` are written alike on every side, once, as a path of
[RFC 3986 §3.3](https://www.rfc-editor.org/rfc/rfc3986#section-3.3): as the
[URL Standard's `pathname` setter](https://url.spec.whatwg.org/#dom-url-pathname) writes a special
URL's path, with what that path leaves outside the RFC's grammar percent-encoded too. First, a lone
surrogate is written as U+FFFD and ASCII tabs and newlines are removed. A first `/` or `\` starts
the path, and a `/` is put there when there is none. Every other `\` reads as `/`. A segment `.`
or `..`, with `%2e` in any ASCII case among its spellings, is resolved: a `..` above the root is
dropped, and a final `.` or `..` leaves the path ending in `/`. Each code point of the
[path percent-encode set](https://url.spec.whatwg.org/#path-percent-encode-set) is written as the
percent-encoding of its UTF-8 octets, in upper case
([RFC 3986 §2.1](https://www.rfc-editor.org/rfc/rfc3986#section-2.1)): the C0 controls, the space,
`"`, `#`, `<`, `>`, `?`, `^`, `` ` ``, `{`, `}`, and every code point past `~`.

The visible characters the URL Standard keeps and RFC 3986 §3.3 does not are percent-encoded as
well: `[` as `%5B`, `]` as `%5D`, `|` as `%7C`, and as `%25` a `%` that opens no escape, one that
two of `0` to `9`, `A` to `F` and `a` to `f` do not follow. Every other character is kept as given,
an escape among them, in its own case: `%2520` stays `%2520`, `%41` stays `%41` and `%7c` stays
`%7c`. A path so written, written again, is itself.

A client sends the path so written as the target of each of its requests, or of its upgrade. A
server takes a request at its path when the path of its target is the one its `pathname` writes,
octet for octet ([RFC 3986 §6.2.1](https://www.rfc-editor.org/rfc/rfc3986#section-6.2.1)). It
normalizes no target, as a gateway normalizes none ([`transcoding.md`](transcoding.md) 3.6): a filter
in front of it may have let that target by for its text, so a server at `/bead` is at no `/b%65ad`.
It corrects none either ([RFC 9112 §3.2](https://www.rfc-editor.org/rfc/rfc9112#section-3.2)): a
server at `bead[path]` is at no raw `/bead[path]`.

A proxy on the way may normalize the path it hands on
([RFC 9110 §4.2.3](https://www.rfc-editor.org/rfc/rfc9110#section-4.2.3)). A `pathname` that crosses
such a proxy is given with its escapes in upper case
([RFC 3986 §6.2.2.1](https://www.rfc-editor.org/rfc/rfc3986#section-6.2.2.1)) and its unreserved
characters unescaped ([§6.2.2.2](https://www.rfc-editor.org/rfc/rfc3986#section-6.2.2.2)): behind it a
server at `beadA%7C` is reached, and one at `bead%41%7c` is not.

Every Bead server takes a path so written (section 15.12), unless it holds `%00`, whose
percent-decoding holds NUL. The written path is what is judged: a NUL in a segment that a dot
segment removes is gone from it, so `"\u0000/.."` writes `/` and is taken. A `pathname` whose
written path holds `%00` is refused, named escaped as a JSON string holds it (section 7.7). A
client refuses it at its connect, after its host (section 13.4) and before anything moves: no
socket opens, and its state, its security and the target a reconnection replays stay as they
were. A server refuses it as it is built.

## 16. Services and procedures

_Identities: `spec/identities.json`._

16.1. A service and its procedures are known by ids and by names. Ids travel: a request names its
procedure by its service id and its procedure id (section 3.1). Names never do: a procedure's name
labels what a side traces and counts, beside its service's id, and is what a debug filter keeps or
leaves out (`debugging.md` sections 4, 6 and 8). This section binds what a side declares: a
resolver registered, a requester made, a notification registered. It changes no envelope: a
reader reads every id section 4 lets it read.

16.2. Each id, and a service's revision, is a whole number of this range:

| What                 | Range              | On the wire                               |
| -------------------- | ------------------ | ----------------------------------------- |
| A service's id       | 1 to 65,535        | in each request, on 2 bytes (section 3.1) |
| A procedure's id     | 1 to 65,535        | in each request, on 2 bytes (section 3.1) |
| A service's revision | 1 to 2,147,483,647 | never                                     |

16.3. Service 0 is the protocol's, and its procedures are these, which a writer writes (section 4.10)
and a side declares none of. A server given a verifier of access tokens answers `authenticate` over every
transport, whatever the procedures its transport takes (section 9.11), and asks no admission of it. Any
other side has no resolver for service 0, and answers it with `SERVICE_UNKNOWN` (section 9.2, step 5).

| Procedure | Name           | Kind    | Its request                                | Its result                            |
| --------- | -------------- | ------- | ------------------------------------------ | ------------------------------------- |
| 1         | `authenticate` | request | a bearer token, as section 13.13 writes it | the milliseconds its session has left |

16.4. A procedure's name is 1 to 63 characters of ASCII, in ABNF
([RFC 5234](https://www.rfc-editor.org/rfc/rfc5234)), each letter's case given by its range:

```abnf
procedure-name = lower 0*62( lower / upper / DIGIT )
lower          = %x61-7A
upper          = %x41-5A
```

`DIGIT` is RFC 5234's core rule
([Appendix B.1](https://www.rfc-editor.org/rfc/rfc5234#appendix-B.1)).

16.5. A name is read whole, character by character. A character outside these rules is in no name,
whatever a case mapping or a normalization makes of it: U+212A, the Kelvin sign, is no `K`. A line
terminator after a name leaves it no name, though a regular expression's `$` may let one by. So
`_OTHER`, the metrics' fallback (`debugging.md` section 8.3), is no procedure's name, and every
procedure's name is a pattern a debug filter reads (`debugging.md` section 6.1).

16.6. Two names are one when they are equal once each ASCII upper-case letter is read as its
lower-case one, compared character by character, and nothing else changed: `getHTTPStatus` and
`getHttpStatus` are one name; `café` and `cafÉ` are two strings, and no name.

16.7. A side SHOULD declare each address — a service id and a procedure id — under one name,
written the same each time, even where another spelling is one name by section 16.6; each name of a
service at one address, two names one by section 16.6; and each service at one revision, for as
long as it runs. A side that counts its calls MUST refuse a declaration of an address under another
name, or of a name of its service at another address (`debugging.md` section 7.3); one of a service
at another revision counts into its series, which no label tells apart (`debugging.md` section
8.1). A filter's word reaches the procedures of its name in every service (`debugging.md` section
6.5).

16.8. Within a service, an id or a name a release declared SHOULD stay its declaration's in every
later release, or be reserved, and never be declared for another: so a peer built against an earlier
release never calls an id that now means another procedure, and within a service a name never comes
to count another procedure. Between two releases of the definitions a builder generates a side from,
the builder's `beadc breaking` holds it, against the last release that carries them; nothing holds
it across definitions, nor on a side written by hand.

16.9. A service's revision counts the releases of its contract, from 1, and does not travel. It
SHOULD move once in a release whose contract differs from the release before, however much moved,
and never back; `beadc breaking` refuses one lowered, or left where the contract moved
(section 16.8). A side holds 0 for a procedure it knows no revision of, a relay's leg B
(section 14.2), and declares none at 0.

16.10. A side MUST refuse a declaration as it is made, never on a call, for the first of these
reasons that applies, before any reason of its own; a declaration refused declares nothing:

| Reason             | A declaration that names                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `out of its range` | a service id, a procedure id or a revision outside 16.2, service 0 (16.3), or one that is no whole number |
| `off its form`     | a procedure's name that is no `procedure-name` (16.4, 16.5)                                               |
| `against its kind` | a procedure whose kind the way it is declared does not take (16.11)                                       |

A side's sentences are its own; a C side reports a code. A side built without the trace and the
metrics (`debugging.md` section 1.2), which keeps no names, never refuses `off its form`, its names
those of the definitions its tables were generated from.

16.11. A procedure's definition may name its kind, how it is called: `request`, a request a client
makes of its server; `notifies`, such a request to a procedure that notifies, which may open a
subscription to it (section 11.2); or `command`, a request a server makes of a client (section
9.1). A procedure's kind is never its envelopes': every call opens with a `REQUEST` (sections 3.1,
9.1), a command's too; and the trace types a call to a procedure that notifies `request`
(`debugging.md` section 4.1). A requester made on a client's router takes `request` and
`notifies`, and one made on a server's takes `command`; a resolver registered on a server's router
takes `request` where it notifies nothing, and `notifies` where it notifies; one registered on a
client's router takes `command`; and a notification registered on a client's router takes
`notifies`. Every way takes a procedure whose definition names no kind.

## 17. Payloads

_Codecs: `spec/codecs.json`._

17.1. A payload is bytes to the envelope (section 6.1), and its procedure reads them: a procedure's
request, its result and its notifications are each of one encoding, which the procedure's definition
names and no envelope carries. This section states four, `raw`, `text`, `json` and `proto`. A side
reads a payload once it is whole (section 12.6), before its resolver or its caller sees it, and
writes one as its encoding says. A relay reads none (section 14.2).

17.2. A payload that does not read, or a value that does not write, fails where it is:

1. a request's payload is answered with `PAYLOAD_UNDECODABLE`, its detail the reason its codec
   refuses it for, and its resolver never sees it (section 9.5); a payload that reads is judged by
   its procedure's rules, as section 18 says;
2. a result's payload fails its call at the requester with `PAYLOAD_UNDECODABLE`;
3. a notification's payload is reported as `PAYLOAD_UNDECODABLE`, and no callback it was read for
   hears it;
4. a request's value fails its call before anything goes out, and no call is made;
5. an answer's value fails as a resolver that fails: the request is answered with
   `PROCEDURE_FAILED`, and the failure reported (section 9.5);
6. a notification's value goes to none of its subscriptions, and the failure is reported.

A codec of this section refuses with its reason, in these words and no others: a reader's
`not UTF-8`, `a byte order mark`, `not JSON`, `a name twice`, `a surrogate alone`,
`a number past a double` or `nested past 64`; a `proto` reader's `not its message`,
`nested past 100` or `a required field unset`; a writer's `a surrogate alone`, `a name twice`,
`nested past 64`, `not a finite number` or `no JSON value`; a `proto` writer's
`a required field unset` or `nested past 100`. The refusal's words are its reason, exactly, at each
place items 1 to 6 name. What more a side knows of a refusal — its library's own words, the record
refused, a required field's name and path — goes with what it reports, never on the wire. A codec
an application writes refuses in words of its own.

A codec that throws other than its refusal is its side's own error, not a payload that does not
read (section 9.0): at item 1, the request is answered with `PROCEDURE_FAILED` and the error
reported, as a rule that fails to judge (section 18.2), never with `PAYLOAD_UNDECODABLE`, which
would have its requester change a payload that may read; at items 2 to 6, it fails as a refusal
does, its words the side's own. The type each language's codec refuses with is the support
matrix's.

A writer MUST NOT write what a reader refuses, as section 4.10 has it of an envelope.

17.3. `raw`: the payload is its bytes, any of them, none included, read and written as they are.

17.4. `text`: the payload is a string in UTF-8 (RFC 3629), none included.

1. A reader MUST refuse bytes that are not UTF-8 — a byte no sequence takes, an overlong form, a
   surrogate's code point, a sequence cut short — where section 7.3 reads a detail's as U+FFFD.
2. A reader MUST keep a leading U+FEFF as a character of the string, never strip it as a signature
   (RFC 3629 §6), as section 7.3 keeps a detail's.
3. A writer MUST refuse a string holding a surrogate alone, where section 7.4 writes a detail's as
   U+FFFD.

17.5. `json`: the payload is one JSON text ([RFC 8259](https://www.rfc-editor.org/rfc/rfc8259)) in
UTF-8, read as an I-JSON message ([RFC 7493](https://www.rfc-editor.org/rfc/rfc7493)) is read, but
for its noncharacters (section 17.6), and written in the canonical form of the JSON Canonicalization
Scheme ([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)), so that one value has one form,
whichever side writes it. Its value may be of any kind, an object, an array, a string, a number or a
literal. A reader MUST refuse:

1. bytes that are not UTF-8 (section 17.4.1);
2. a byte order mark, which RFC 8259 §8.1 lets a parser ignore;
3. bytes that are not one JSON text: none, two values, a comment, a trailing comma, `NaN`, a leading
   zero, or white space other than space, tab, line feed and carriage return;
4. an object that names a member twice, its names compared once their escapes are read (RFC 7493
   §2.3);
5. a name or a string holding a surrogate alone, which only an escape writes (RFC 7493 §2.1);
6. a number that rounds past the largest finite double, as `1E400` does;
7. an array or an object nested deeper than 64, the outermost at depth 1, as RFC 8259 §9 lets a
   parser bound it. A reader MUST refuse it before it builds anything deeper.

A reader that finds more than one of these refuses with the first in this order: item 1; item 2;
item 7, counted over the whole text before anything of it is read, each `[` and `{` outside a
string one level in and each `]` and `}` one level out, the count free to fall below 0, a string
running from its quotation mark to the next one that no backslash escapes, or to the text's end, a
backslash escaping the character after it within a string alone; item 3, of the whole text, as an
I-JSON message is a JSON text first (RFC 7493 §2); then, of items 4, 5 and 6, the one the text meets first,
reading from its start: a name or a string holding a surrogate alone at that name or string, a
name its object gave before at that name, a number past a double at that number.

17.6. A reader reads a number as the IEEE 754 double nearest it, a tie to the even, as ECMAScript's
`JSON.parse` does: digits past a double's are rounded, an integer past 2⁵³ − 1 might not stay exact,
and a number whose magnitude is 2⁻¹⁰⁷⁵ or less, half the smallest positive double, 2⁻¹⁰⁷⁴,
reads as 0. A value that needs more travels as a string, as RFC 7493 §2.2 recommends. A reader
takes a noncharacter, which RFC 7493 §2.1 refuses and Unicode's Corrigendum #9 lets be
interchanged. What it hands its application is the value of the payload's canonical form
(section 17.7): `1.0` and `1` are one value, and `12345678901234567890` is `12345678901234567000`.

17.7. A writer writes a value's canonical form (RFC 8785 §3.2), and nothing else:

1. no white space between tokens;
2. `null`, `true` and `false`;
3. a string between quotation marks, each character as it is, but `"` and `\` written `\"` and
   `\\`; U+0008, U+0009, U+000A, U+000C and U+000D written `\b`, `\t`, `\n`, `\f`
   and `\r`; and the rest of U+0000 to U+001F written `\u` and four lower-case hexadecimal
   digits;
4. a number as ECMAScript's Number::toString writes its double, −0 as `0`;
5. an array's elements in their order;
6. an object's members sorted by their names, compared as sequences of UTF-16 code units, at every
   depth;
7. the whole in UTF-8.

A writer MUST refuse a value no reader takes: a number that is not finite, a name or a string holding
a surrogate alone, an object that names a member twice, an array or an object nested deeper than 64,
and anything else JSON has no value for, a language's own — JavaScript's `undefined`, a function, a
`BigInt` — among them.

17.8. A value a side writes reads back to the value of its canonical form, as section 17.6 reads it,
and a payload read and written again is its canonical form: an echo answers
`{ "b" : "Jos\u00e9", "a" : 1.0 }` with `{"a":1,"b":"José"}`:

```text
7B 22 61 22 3A 31 2C 22 62 22 3A 22 4A 6F 73 C3 A9 22 7D
```

17.9. `proto`: the payload is a protobuf message in protobuf's binary wire format, its message the
one the procedure's definition names. What that format takes, refuses and writes is protobuf's, as
its [Encoding](https://protobuf.dev/programming-guides/encoding/) guide and its
[Language Guide](https://protobuf.dev/programming-guides/proto3/) state it; this section restates
none of it, and a side reads and writes through its stock protobuf library, the one it takes as
published, in whose place nothing of Bead's reads or writes the binary format, and the code its
generator writes for the message. What is Bead's:

1. Bytes that are no encoding of the message do not read (section 17.2).
2. An empty payload is the message with no field set.
3. A reader MUST refuse a message nested more than 100 deep below the top one, a group and a map's
   entry each counting as a message, as a map's entry is one on the wire
   ([Encoding](https://protobuf.dev/programming-guides/encoding/), "Maps"), and sets that bound in
   its library rather than leaving it to the library's default. A writer MUST refuse a value so
   nested (section 17.2).
4. A string's leading U+FEFF is a character of it (section 17.4.2).
5. A field the message declares, at a wire type its type does not take, does not read (section
   17.2), a map's entry's key and value among them, where protobuf's reference parsers keep it as
   an unknown field: one stock library reads it as its declared type, which may take a record past
   its message, so every side refuses it. A repeated scalar of a numeric type takes its own wire
   type and the length-delimited, packed or not
   ([Encoding](https://protobuf.dev/programming-guides/encoding/), "Packed Repeated Fields").
6. A map's entry with a field other than its key and its value does not read (section 17.2).
   protobuf's own parsers part on one: C++, Java and Go skip the field and keep the entry, and upb, by
   which Python, Ruby and PHP read, keeps the whole entry out of the map, among the message's unknown
   fields. So every side refuses it, and no two readers act on different maps.
7. A message that leaves a field of `LEGACY_REQUIRED` presence unset — proto2's `required`, an
   edition's `features.field_presence = LEGACY_REQUIRED` — does not read (section 17.2), and a
   writer MUST refuse to write it. protobuf has such a field "required for parsing and
   serialization" ([Feature Settings](https://protobuf.dev/editions/features/#field_presence)).
   Its C++, Java and Go parsers refuse one, and so do Go's writer, upb's and protobuf-es's, while
   C++ checks only in a debug build, Google.Protobuf reads and writes it, and Buffa reads it and
   writes its default in its place.

   Every message the payload holds is looked into, of any syntax: a singular field's, a repeated
   field's items, a map's values, a group and a delimited field. An extension, which every side
   reads as an unknown field, is not looked into. Neither is an `Any`'s message, which the payload
   holds as bytes, as C++ and Go hold it in their JSON mapping too.

   The walk takes a message's own fields first, by their numbers. It then takes each message it
   holds, depth first, by field number: a repeated field's items by index, a map's entries by key
   in section 18.5's order. The first field it finds unset is the one refused.

   A field is unset where the message, once read, holds no value of it. A field that one of a
   message's records sets, where the message is given twice, is set. A map's value is the last
   its key was given. A closed enum's field is unset where item 8 leaves it so.

8. A singular field of a closed enum — proto2's, an edition's `features.enum_type = CLOSED` —
   takes no record whose number its enum declares no value of. Such a record sets nothing
   ([Enum Behavior](https://protobuf.dev/programming-guides/enum/)), and a reader drops it before
   its library reads, so a message read and written again holds none of it, where protobuf keeps
   it among the message's unknown fields and writes it again (Enum Behavior;
   [Language Guide](https://protobuf.dev/programming-guides/proto3/), "Unknown Fields"): a
   leveling the support matrix keeps. The field holds the last
   declared number its records give, or none, and a `oneof` it is a member of holds what its
   other records give it. A repeated field's items and a map's values keep such a number on every
   side, where protobuf's Enum Behavior sets it among the unknown fields: a leveling the support
   matrix keeps.

Where the stock libraries part on what protobuf states no rule of, the support matrix says what
each does. The `proto` rows of `spec/codecs.json` read and write `Probe`, the message of
`spec/codecs.proto`.

## 18. Payload rules

_Validations: `spec/validations.json`._

Its verdicts judge the messages of `spec/validations.proto`, each bound as a request, by the rules
that file gives them.

18.1. A procedure's request may be held to rules beyond its encoding: for a `proto` binding, those
protovalidate's options give its message — `(buf.validate.field)`, `(buf.validate.oneof)` and
`(buf.validate.message)` of `buf/validate/validate.proto` at
[v1.2.2](https://github.com/bufbuild/protovalidate/blob/v1.2.2/proto/protovalidate/buf/validate/validate.proto)
— each meaning what that file states of it; for any binding, a function its side is given. The
rules judge the payload alone: what needs data or a call's context — a name already taken, a
balance, a right — is its resolver's, which answers a failure of its procedure's own (section 9.5),
never `PAYLOAD_INVALID`.

18.2. A side that answers a request judges it on every call, once its payload reads and before its
resolver sees it. A request its rules refuse is answered with `PAYLOAD_INVALID` and its violations
(18.6), and its resolver never sees it. A requester MAY judge its request's value before it goes,
when its application asks it to: a value its rules refuse fails its call before anything goes, with
`PAYLOAD_INVALID` and the same detail, written under its own bound, as a call refused before it
goes (section 9.1). A result and a notification are not judged. A side judges every rule, but
holds of the violations no more than its detail can carry (18.6), and counts the rest. A rule that
fails to judge, as an application's function that throws, is the side's own error:
`PROCEDURE_FAILED`, reported (section 9.0).

18.3. A violation is the breach of one rule:

| Member      | What it holds                                                                                                                                                                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fieldPath` | the path from the request's message to the field (18.4); absent for a rule of the message itself                                                                                                                                                                                                             |
| `ruleId`    | the rule's id, protovalidate's `rule_id`: a standard rule's, as `string.min_len`, `int32.gte_lte`, `required`, `enum.defined_only`; a CEL rule's own `id`                                                                                                                                                    |
| `bounds`    | the members its rule takes, by their names in `validate.proto`, each as protobuf's JSON mapping writes its type: a 64-bit integer as a string, bytes in base64, a `float` as the double it is, a value not finite as `"Infinity"`, `"-Infinity"` or `"NaN"`; absent for a rule that takes none, a flag alone |
| `message`   | its words (18.8)                                                                                                                                                                                                                                                                                             |
| `forKey`    | `true` where it is a map key's; absent otherwise                                                                                                                                                                                                                                                             |

18.4. A field's path is its fields' names from the request's message, each as its `.proto`
declares it, by `.`, an item by its index and a map's entry by its key; a wrapper's field is named
alone, never its `value`; a `oneof`'s `required` names the oneof, in ABNF
([RFC 5234](https://www.rfc-editor.org/rfc/rfc5234)) with its case-sensitive strings
([RFC 7405](https://www.rfc-editor.org/rfc/rfc7405)):

```abnf
field-path = element *( "." element )
element    = name [ "[" subscript "]" ]
name       = ( ALPHA / "_" ) *( ALPHA / DIGIT / "_" )
subscript  = ( [ "-" ] 1*DIGIT ) / %s"true" / %s"false" / json-string [ "..." ]
```

`ALPHA` and `DIGIT` are RFC 5234's core rules
([Appendix B.1](https://www.rfc-editor.org/rfc/rfc5234#appendix-B.1)), and `json-string` is a string
in section 17.7's form, RFC 8785's. A string key is written whole when its UTF-8 holds in 64 bytes;
otherwise its first 64 bytes, back to the start of the character the cut fell in, followed by `...`
outside its quotation marks, which no key's own characters can write. So `items[2].name`,
`labels["zz"]`, `labels["a\tb"]`, `by_id[-1]`, `flags[true]`, `labels["kkkk…k"...]`, `choice`. The
rendering is Bead's own: protovalidate's `FieldPath` is a list of elements, and its implementations
render a string differently.

18.5. A side judges every rule, its violations in this order: the message's fields, by
their numbers, each by its `required`, then its `cel` rules in their order, then its type's rules
by the numbers of their members in their rules' message, then a repeated field's items by index
and a map's entries by key — integers ascending, `false` before `true`, strings by code points —
each item, or each entry's key then its value, by the same steps, then the message it holds, when
set, by the same steps; then the message's own rules: `cel_expression` and `cel` in their order,
`(buf.validate.message).oneof` in its order, each oneof's `required` in their declaration's
order. A side MAY stop at the first violation, when its application asks it to, and gives that one
alone.

18.6. `PAYLOAD_INVALID`'s detail is lines, joined by one U+000A and none after the last, each a
JSON text in section 17.7's form: the first violations in 18.5's order, each an object of 18.3's
members, then a closing line, `{"more":N}`, N the violations it leaves out, or `{"stopped":true}`
where its side stopped at its first violation. A writer writes the violations in their order while
they hold in the detail's bound (section 7.4) with 26 bytes kept for the closing line: each whole,
or, where it does not hold whole, without its `message`, then without its `bounds` too; the first
whose `fieldPath`, `ruleId` and `forKey` alone do not hold ends the lines, and is counted in `more`
with every one after it. A writer writes no member empty: no `fieldPath` or `message` of `""`, no
`bounds` of `{}`, no `forKey` but `true`; and N at most 2^53 − 1, the largest integer an I-JSON
number holds exactly (RFC 7493 §2.2), a count past it written as 2^53 − 1. A detail whose bound
holds no closing line is empty.

```text
{"bounds":{"lte":10},"fieldPath":"from","message":"must be less than or equal to 10","ruleId":"int32.lte"}
{"more":0}
```

18.7. A reader reads a `PAYLOAD_INVALID`'s detail line by line, each read as section 17.5 reads a
`json` payload: the lines that read as violations, up to the first that does not, are its
violations, and a closing line its count. A detail cut by its reader's bound (section 7.3), or by a
relay's on its other leg, keeps its whole lines; one with no closing line leaves what it left out
uncounted. A member empty is absent, as protovalidate drops an empty field path or message: a
`fieldPath` or a `message` of `""`, a `bounds` of `{}`, a `forKey` of `false`, the line kept; a
`ruleId` of `""` is an id, an id-less CEL rule's. A closing line's N is an integer from 0 to
2^53 − 1, its number read as section 17.6 reads one; any other is no closing line, and the detail
is uncounted. A violation without its `message` takes the words 18.8.6 gives its rule from its
`ruleId` and its `bounds`, where they give them; `required`'s and `message.oneof`'s depend on what
was judged, and such a violation keeps none. A detail whose first line is neither — empty, or
another text — gives none, and the failure stands by its code.

18.8. What a rule reads:

1. A field with explicit presence — a message, a wrapper, an `optional` field, a `oneof`'s member,
   one whose edition's `field_presence` is `EXPLICIT` — is judged by `required` alone while unset,
   a wrapper by its scalar's rules on its value once set, and as it reads once set, at its zero
   too; one with implicit presence is judged as it reads, its zero when absent; a repeated field and
   a map are never unset, empty being their zero. `required` refuses an unset field, an implicit
   one at its zero, and an empty repeated field or map. `IGNORE_IF_ZERO_VALUE` judges nothing of a
   field of implicit presence at its zero, a repeated field or a map empty among them, and is the
   default on one of explicit presence; `IGNORE_ALWAYS` nothing of the field, nor of the message it
   holds. A field a `(buf.validate.message).oneof` names takes `IGNORE_IF_ZERO_VALUE` unless it
   states its own, and that rule counts it set as `required` reads it.
2. A string's length counts its code points, its bytes its UTF-8 bytes.
3. A number compares as its type: a `float` and its bounds as 32-bit floats, a 64-bit integer
   whole, never through a double. NaN breaks every bound, `finite` refuses NaN and the
   infinities, and a range whose lower member is past its upper takes the values outside it.
4. `unique`, `in`, `not_in` and `const` compare as `==` does: `0.0` and `-0.0` are one, two NaN two.
5. `pattern` is RE2's syntax, matched anywhere in the string unless anchored: `.` any character
   but `\n`; `\d`, `\s`, `\w` and `\b` of ASCII; `$` at the string's end alone without `(?m)`;
   `(?i)` by Unicode 17.0.0's simple case folding, and its classes of Unicode 17.0.0, whatever its
   platform's. A side matches in time linear in the string's length, a constant per character
   whatever the pattern, never by backtracking.
6. A standard rule's words are those its rule in `validate.proto` writes, by its expression or,
   where it gives one, its `message`: `%s` and `%d` writing an integer whole, a `float` or a
   `double` as section 17.7.4 writes the double it is — a float's widened to a double — and NaN and
   the infinities `NaN`, `Infinity` and `-Infinity`, a list as `[`, its items by `, `, `]`, a string
   as it is; `%x` bytes in lower-case hexadecimal. The rules protovalidate plays itself give
   `value is required` for `required`, `value must be one of the defined enum values` for
   `enum.defined_only`, `exactly one field is required in oneof` for a oneof's `required`, and, for
   `(buf.validate.message).oneof`, `only one of ` its fields by `, ` ` can be set`, or, where it
   requires one, `one of ` its fields ` must be set`. A CEL rule's are its `message`, else the
   string it gives, else `"` its expression `" returned false`. `spec/validations.json` holds each.
   A reader gives the words of a violation from its `ruleId` and its `bounds` (18.7) to these ids
   alone, of the rules beadc compiles, each by the template its rule formats in `validate.proto`,
   each `%s`, `%d` or `%x` written from the member beside it, `N` any of the twelve number types:

   - `N.const`, `bool.const`, `enum.const`: `must equal %s`, of `const`;
   - `N.lt`, `N.lte`, `N.gt`, `N.gte`: `must be less than %s`, `must be less than or equal to %s`,
     `must be greater than %s`, `must be greater than or equal to %s`, of their member;
   - `N.gt_lt`, `N.gt_lte`, `N.gte_lt`, `N.gte_lte`: `must be greater than %s and less than %s`, its
     lower member's words then its upper's by `and`, of its lower member then its upper; each
     `_exclusive` alike, by `or`;
   - `N.in`, `string.in`, `enum.in`: `must be in list %s`; `N.not_in`, `string.not_in`,
     `enum.not_in`: `must not be in list %s`; of their member;
   - `float.finite` and `double.finite`: `must be finite`; `enum.defined_only`:
     `value must be one of the defined enum values`; `repeated.unique`:
     `repeated value must contain unique items`; of no member;
   - `string.const`: ``must equal `%s` ``; `string.len`, `string.min_len`, `string.max_len`:
     `must be %s characters`, `must be at least %s characters`, `must be at most %s characters`;
     `string.len_bytes`, `string.min_bytes`, `string.max_bytes`: `must be %s bytes`,
     `must be at least %s bytes`, `must be at most %s bytes`; `string.pattern`, `string.prefix`,
     `string.suffix`, `string.contains`, `string.not_contains`:
     ``does not match regex pattern `%s` ``, ``does not have prefix `%s` ``,
     ``does not have suffix `%s` ``, ``does not contain substring `%s` ``,
     ``contains substring `%s` ``; of their member;
   - `bytes.const`: `must be %x`; `bytes.len`, `bytes.min_len`, `bytes.max_len`: `must be %s bytes`,
     `must be at least %s bytes`, `must be at most %s bytes`; `bytes.prefix`, `bytes.suffix`,
     `bytes.contains`: `does not have prefix %x`, `does not have suffix %x`, `does not contain %x`;
     of their member;
   - `repeated.min_items`, `repeated.max_items`: `must contain at least %d item(s)`,
     `must contain no more than %s item(s)`; `map.min_pairs`, `map.max_pairs`:
     `map must be at least %d entries`, `map must be at most %d entries`; of their member.

   `in` and `not_in` take a list of scalars, every other member a scalar: a string, a number,
   `true` or `false`; `%x` takes a string of base64 as RFC 4648 §4 writes it, its standard alphabet,
   padded, no white space. Any other id gives none — `bytes.pattern`, `bytes.in` and
   `bytes.not_in`, which beadc does not compile, an id `validate.proto` does not define, as
   `bool.in` or `enum.lt`, and a CEL rule's — nor does a member its template takes that is missing
   or of another shape, a list nested among them.
