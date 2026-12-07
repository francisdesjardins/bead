# 0060 — A failure's detail goes into its error's message escaped, as a JSON string holds it

- **Status**: accepted
- **Scope**: the protocol, and every side: section 7.7 of [`spec/spec.md`](../../spec/spec.md)
  and the `escapedDetails` vectors of [`spec/vectors.json`](../../spec/vectors.json); the message
  of the error that is a failure, the TypeScript side's `FailureError`, the C# side's
  `FailureException`, and the Rust side's `Failure` with the `Failure` variants of `CallError` and
  `RouterError` that display it; the function each side escapes a text with, `escapedOf`,
  `Escaped.Of` and `escaped_of`; and the lines `beadc init`'s mains and `examples/hello` print. A
  failure's record and the reading of its detail stay
  [0001](0001-the-envelope-sits-at-fixed-offsets.md)'s and spec 7.3's; what a server tells of a
  refusal [0026](0026-a-server-tells-each-refusal-it-judges-and-a-client-names-the-one-it-reads.md)'s,
  and of an access it refuses
  [0034](0034-a-server-tells-each-access-it-refuses-never-the-credential.md)'s; one behaviour on
  every side [0004](0004-one-behaviour-in-every-language.md)'s; the names of the public surface
  [0047](0047-every-side-shows-one-public-surface.md)'s.

## Context

A failure's record ends with its detail in UTF-8 (spec 7.1). A reader reads bytes that are not
UTF-8 as U+FFFD and keeps every other character (7.3), so a peer's LF, CR, ESC, C1 controls,
U+2028 and bidi controls reach it intact. The detail is for a person (7.6), and each side writes
it into the message of the error the failure raises, after `: `. A message that carries the detail
as it came carries those characters with it. The interop servers and `examples/hello`'s servers
print `<handle>: <message>`. Run against the six of them, one detail holding LF, CR, ESC and
U+202E made each write two lines for one report, the second a forged
`FORGED;ip=10.9.8.7: local server protocol failure 33 ACCESS_DENIED: …`.

No library writes a log. The libraries' doc comments show `console.error(error)` as the way to log
a router's error (`router-client.ts:208`, `router-server.ts:207`, `server.ts:140`), so an
application that does logs the peer's text as it came. The programs a side ships, `beadc init`'s
mains, `examples/hello` and the interop servers, write lines of their own: a failure's message, a
text answer, a non-text answer, a notification, a violation's words, the run's last error.

The standards weighed:

- [CWE-117](https://cwe.mitre.org/data/definitions/117.html), Improper Output Neutralization for
  Logs: the product "constructs a log message from external input" and does not neutralize it. Its
  mitigation: "Use and specify an output encoding that can be handled by the downstream component
  that is reading the output". It binds what writes a log, which in Bead is the programs a side
  ships. The libraries build the message an application logs, so escaping it there is defense in
  depth.
- [CWE-150](https://cwe.mitre.org/data/definitions/150.html), Improper Neutralization of Escape,
  Meta, or Control Sequences: ESC, CSI and the other controls a terminal acts on, which break no
  line.
- OWASP ASVS 5.0 V16.4.1, Level 2: "Verify that all logging components appropriately encode data to
  prevent log injection." The OWASP Logging Cheat Sheet asks to sanitize event data, CR, LF and
  delimiters named, and to "Encode data correctly for the output (logged) format".
- [RFC 8259 §7](https://www.rfc-editor.org/rfc/rfc8259#section-7) and spec 17.7 item 3: a string's
  `"` and `\` written `\"` and `\\`, U+0008, U+0009, U+000A, U+000C and U+000D written short, the
  rest of C0 as `\u` and four digits, lower case in 17.7. A string holding a surrogate alone has no
  UTF-8 form, and RFC 8259 §8.2 leaves its reading to the reader.
- Log writers escape their own escape character: Apache httpd's `mod_log_config` writes `"` and `\`
  with a backslash before them, and nginx's `log_format` with `escape=json` writes them `\"` and
  `\\`.
- Unicode: Cc is U+0000 to U+001F and U+007F to U+009F; Zl is U+2028 and Zp U+2029.
  [UAX #9](https://www.unicode.org/reports/tr9/) §2.1 to §2.5 name the explicit formatting
  characters U+202A to U+202E and U+2066 to U+2069, whose effect lasts to their closing character
  or the paragraph's end. §2.6 names the implicit marks U+200E, U+200F and U+061C, which act like
  strong letters and open nothing that outlasts them. rustc's `text_direction_codepoint_in_literal`
  lint names the same nine explicit characters (Trojan Source, CVE-2021-42574).

The options not taken:

1. **Leave the message raw, for each logger to encode.** CWE-117 and ASVS V16.4.1 bind the logger,
   but the libraries' doc comments show logging the error as it comes, so every application would
   have to know that its message ends with a peer's text.
2. **Leave the detail out of the message**, on the field alone, as 0034 keeps "an admission's
   detail, which is the application's text (CWE-117, CWE-532)" out of a server's tell. A telemetry
   tell is read by an operator's listener with no person's question behind it. An error's message
   is where a person reads why a call failed, which 7.6 gives the detail to, and "client
   application failure 7" alone loses that why.
3. **Refuse a failure whose detail holds a control**, at the reader. 7.3 reads a bad byte rather
   than refuse the failure it explains, and 18.6 joins a `PAYLOAD_INVALID` detail's lines with an
   LF.
4. **Forbid controls at the writer.** A hostile peer ignores it, and 18.6 needs the LF.
5. **Replace a control with U+FFFD or `?`.** The text loses what came, and `\r` and ESC read alike.
6. **Each language's own escaper.** `JSON.stringify` leaves DEL, C1, U+2028 and the bidi controls
   raw; .NET's `JsonEncodedText` writes upper-case digits and, with its default encoder, every
   character outside ASCII; Rust's `escape_debug` writes `\u{1b}`. That is three sets in three
   forms, against 0004.
7. **`\` and `"` written as they are**, so that a second pass changes nothing. Two texts then
   escape alike, so the form follows no standard's encoding and no reader reads it back, which
   CWE-117's mitigation asks for.
8. **`\` escaped and `"` left raw.** It reads back by a rule of Bead's own, and by no JSON reader.
9. **A wider set: every Cf, or the implicit marks.** Escaping Cf breaks emoji joiners (U+200D) and
   tags. The marks act as strong letters in right-to-left text (UAX #9 §2.6), and are on neither
   rustc's list nor Trojan Source's.
10. **Escape the field too.** 18.7 and `violationsOf` read the exact detail.
11. **The mains print every library message as it is**, and escape only the text they compose.
    ASVS V16.4.1 binds the mains, and their line for a close reason, a refusal mark, a broker's
    REFUSE reason or the gateway's report would stay raw.
12. **The mains pass every line through the function.** A failure's message, escaped already,
    would be escaped again.
13. **A private escaper in each main and example**: three copies in every project `beadc init`
    writes, where one public function a side serves them and any application.
14. **`examples/hello` prints a `PAYLOAD_INVALID`'s detail escaped**, `{\"bounds\":…}\n{\"more\":0}`,
    in an example meant to read plainly. Its violations read through the side's reader show 18.7
    and read as words.
15. **Leave a non-text answer to the runtime's print.** The sides differ there: C#'s
    `JsonElement.ToString()` writes a JSON string's value without its escapes, so an answer holding
    LF breaks the line; `JSON.stringify` and `ToString()` keep the bidi controls raw; Rust's
    `{value:?}` escapes them all.
16. **Leave the run's last error to the runtime.** Node and .NET print it with C1 raw, and a refused
    connect's `bead-refusal` field brings a byte 0x9B into it as U+009B on both.
17. **A generated `src/lines.ts` in a TypeScript project of `beadc init`**, shared by `main.ts` and
    `calls.ts`. It would move every list of what init writes.
18. **A writer of `vectors.json` that escapes by General_Category.** Cn changes with each Unicode
    version, so the file's bytes would follow the Unicode data of the Python that writes it.

## Decision

**A side writes a failure's detail, escaped, into the message of the error that is that failure**
(spec 7.7). The rule is 17.7's string with more ranges: `"` and `\` as `\"` and `\\`; U+0008,
U+0009, U+000A, U+000C and U+000D as `\b`, `\t`, `\n`, `\f` and `\r`; the rest of C0, DEL, C1,
U+2028, U+2029, U+202A to U+202E and U+2066 to U+2069 as `\u` and four lower-case hexadecimal
digits; every other character as it is. The escaped text is the body of a JSON string (RFC 8259
§7), which any JSON reader reads back between quotation marks. It holds no character that breaks a
line, no explicit bidirectional formatting character, whose effect outlasts it, and no control that
starts a terminal's control sequence. The error is the TypeScript side's `FailureError`, the C#
side's `FailureException`, and the Rust side's `Failure`, with the `Failure` variants of
`CallError` and `RouterError` that display it.

**The error keeps its detail as it came.** `FailureError.detail`, `Failure.Detail` and
`Failure::detail()` are what 7.3 read, so 18.7's reader and `violationsOf` read the exact detail.

**One public function a side escapes any text alike**: `escapedOf` on the TypeScript side, exported beside
`FailureError` from each entry that exports it, `Escaped.Of` on the C# side and `escaped_of` on
the Rust side, named as `violationsOf` is in `tools/names.tsv` (rendered: of). A surrogate alone
passes as it is, and a UTF-8 writer writes it as U+FFFD: the TypeScript and C# sides can hold one,
from a detail raised locally or `String(error)` of a thrown value, and the Rust side's `str`
cannot. A peer's detail holds none (7.3), nor a violation's words (17.5). It is not written
`\udxxx`, which System.Text.Json refuses.

**Each piece of text a program prints is escaped once.** `beadc init`'s mains and `examples/hello`
write each line through one small function of their own, `lineOf`, `Lines.Of` or `line_of`:

- the message of an error that is a failure as it is, since the library escaped it, told by a type
  each side has: `instanceof FailureError`, `is FailureException`, and on the Rust side a
  `RouterError::Failure`, a `CallError::Failure` or a `Failure`, found by `downcast_ref`;
- the message of any other error through the side's function. Its words may hold a peer's text the
  library leaves raw: a close reason, a refusal mark, a broker's REFUSE reason, the gateway's
  report. A wrapper whose words hold a failure's message has that message escaped twice, still one
  line, read back by two reads;
- every answer and every notification through the side's function: a text as it is given, another
  value as the text the main writes of it, `JSON.stringify` on the TypeScript side and `ToString()`
  on the C# side, a `JsonElement` of kind `String` through its `GetString()`. The Rust side writes
  a value that is not text with `{value:?}`, which escapes the whole set, and a text notification
  through its binding's `shownOf`, as a result is;
- a failure's `detail` field, a violation's words and every other piece of a peer's text through
  the side's function.

`examples/hello` prints a `PAYLOAD_INVALID`'s violations through the side's reader, each its field
path, its words and its rule, on one line:
`countDown from 11: PAYLOAD_INVALID, from: must be less than or equal to 10 (int32.lte)`. A
violation without words is `<field> (<rule>)`, one without field and words `(<rule>)`, a map's key
`key of <field path>`, a `ruleId` of `""` without parentheses, a side that stopped `, then
stopped`; a count of 0 or a detail uncounted adds nothing.

**The run's last error is a line of the program.** Each main runs in one `try` from its wiring's
creation, the C# side's `await using` declaration inside it so that its dispose ends there. Its
`catch` writes `<name>: <line>` through the line function and exits 1: the TypeScript side in the
write's callback, so that the line is not lost on a pipe; the C# side by `Environment.ExitCode = 1`
in init and `return 1` in hello. The Rust side's mains turn each error into its line while its type
is known, and `exit_of` and `main` print that line as it is. The C# side's init calls catch
`Exception`, as the TypeScript and Rust sides' write every error.

**`vectors.json` writes the characters no reader of it sees as their escapes**, from a fixed table:
U+007F to U+009F, U+061C, U+200B to U+200F, U+2028 to U+202E, U+2060 to U+206F and U+FEFF. Its
bytes follow the file alone, never a Unicode version, and the `escapedDetails` entries read as
what they hold.

## Consequences

- **A `PAYLOAD_INVALID` message shows `\"`**:
  `server protocol failure 52 PAYLOAD_INVALID: {\"bounds\":{\"lte\":10},…}\n{\"more\":0}`. An
  application reads the violations from the field through `violationsOf`, never from the message.
- **Every JSON answer a project of `beadc init` prints shows `\"`.** Avoiding it would take a second
  writer of 7.7's set inside JSON, on every side.
- **A failure printed whole is outside 7.7.** The TypeScript side's `util.inspect(error)` leaves
  U+2028, U+2029 and the bidi controls raw in `detail:`, and a `json` codec's cause quotes the
  payload raw; the C# side's `Failure` record prints raw; the Rust side's `{:?}` escapes all of it.
  No clause governs a whole-object print, so the difference is no row of
  [`docs/support.md`](../support.md).
- **The vectors' writer moves one line of `vectors.json`**: the detail of 7.3's entry
  `a leading U+FEFF kept` is written `﻿a`, its value the same.
- **Its gates**: the ten `escapedDetails` vectors, which every side plays by name through its
  function and the error its reader raises; the twins under one title,
  `escapes a failure’s detail in its message, and keeps the detail as it came`, which
  `tools/check-twins.mjs` holds; `tools/check-names.mjs`, which holds the three functions to
  `tools/names.tsv`; and `spec/check.py`, which holds unit 7.7's text to `spec/units.txt` and each
  side to reading the group ([0006](0006-a-rule-has-its-gate.md)).

What stays ahead, each a change of its own:

- **A peer's other text in an error's message**, escaped through the same function on every side,
  and 7.7 widened to it, by a round of its own: the gateway's report of a refused scheme, "the
  server takes none of the scheme this gateway presents: …" (`http-gateway.ts:1155-1158`,
  `HttpGateway.cs:1163`, `gateway/host.rs:2605-2608`), with a twin on a fake server leg; a
  WebSocket's close reason; the `bead-refusal` mark (`http-transport-client.ts:922-926`,
  `websocket-transport-client.ts:182-186`, `HttpTransportClient.cs:1050` and `:1245`,
  `WebSocketTransportClient.cs:1108`); a broker's REFUSE reason (`broker-transport-client.ts:104-105`,
  `BrokerTransportClient.cs:55`, `broker/participant.rs:396`); the Rust side's
  `CallError::Disconnected`; and the interop servers' lines. The mains and `examples/hello` then
  print those messages as they are, in the same change.
- **A failure printed whole, brought to 7.7's rule**: the TypeScript side's `FailureError` writes its
  fields for inspection through `escapedOf`, and the `json` codec stops keeping V8's error, which
  quotes the payload, as its cause (`payloads.ts:492-496`); the C# side's `Failure` gets a
  `PrintMembers` that writes `Detail` through `Escaped.Of`.
- **The guides print a failure's detail through `escapedOf`** (`docs/guides/getting-started.md`),
  at the next pass of `bead-onboarding-docs`.
- **DevTools shows a failure's detail escaped**, in its detail view (`devtools/views/detail.ts`)
  and in its one-line words (`devtools/model/words.ts`), bidi controls included.
- **A gate in `tools/check-init.mjs`** runs a client of `beadc init` against a hostile stub: a
  failure's detail, a JSON string answer, a refused connect's mark.

## The Tenth Man

The change met two dissenting agents at xhigh effort
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)): the first against `develop` at
`38220b03`, the second against the revised design at `3da0d1a9`. Each objection was checked against
the code or a probe before it was answered.

### The first round

Eleven objections were accepted and one in part.

| Objection                                                                                                                                                                                       | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **O1.** A failure printed whole still carries a peer's characters raw, and the sides differ there, so "the sides do the same" and a CHANGELOG line that no peer can forge a log line overclaim. | **Accepted.** The TypeScript side's `util.inspect(error)` leaves U+2028, U+2029 and the bidi controls raw in `detail:`, and a `json` codec's cause quotes ESC raw; the C# side's `Failure` record prints raw; the Rust side's `{:?}` escapes all of it. 7.7, this record and the CHANGELOG speak of the error's message alone, and parity is claimed for it. The whole-object prints are ahead, named here. No clause governs them, so no row of `docs/support.md` follows.                                                                                                                                                                                               |
| **O2.** Leaving `\` unescaped makes two texts print alike, follows no log escaper, departs from the 17.7 form it cites, and rests on a second pass alone.                                       | **Accepted.** The rule writes `"` and `\` as `\"` and `\\`, so the escaped detail is a JSON string's body that any JSON reader gives back (RFC 8259 §7, spec 17.7 item 3). Each piece of text is escaped once, and each side tells a failure's message by a type it has. The cost is named: a `PAYLOAD_INVALID` message shows `\"`.                                                                                                                                                                                                                                                                                                                                       |
| **O3.** The CHANGELOG claims more than the change does.                                                                                                                                         | **Accepted.** It says that the message of the error that is a failure writes its detail escaped. Close reasons, refusal marks, REFUSE reasons and the gateway's report are ahead, named here.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **O4.** CWE-117 and ASVS V16.4.1 do not require the library change: no library writes a log.                                                                                                    | **Accepted.** No library's `src/` writes a log. This record cites CWE-117 and ASVS V16.4.1 for the programs that write one, `beadc init`'s mains and `examples/hello`, and calls the message's escaping defense in depth for an application that logs the error as the doc comments show (`router-client.ts:208`).                                                                                                                                                                                                                                                                                                                                                        |
| **O5.** "printable" promises what the rule does not give.                                                                                                                                       | **Accepted.** Python's `str.isprintable` is false for 14 of 17 characters the rule keeps. The names are `escapedOf`, `Escaped.Of` and `escaped_of`, after Rust's `escape_debug` and .NET's `JsonEncodedText.Encode`, rendered as `violationsOf` is; the group is `escapedDetails`.                                                                                                                                                                                                                                                                                                                                                                                        |
| **O6.** The acceptance never runs a project `beadc init` writes.                                                                                                                                | **Accepted.** The acceptance runs one project a language: its contract B client against a stub that answers each call a forged detail, its contract A client against a stub whose `echo` answer holds LF, ESC and U+202E, one line each. A gate in `tools/check-init.mjs` is ahead.                                                                                                                                                                                                                                                                                                                                                                                       |
| **O7.** The gateway's report and its twins, the 7.3 `failures` entry and the whole-file writer rule do not belong in this change.                                                               | **In part.** The gateway's report is ahead: its twin needs a fake server leg that no side's suite has (`http-gateway.test.ts:653-661` matches only the report's prefix). Until then the mains and `examples/hello` escape its line as they escape every message that is not a failure's. The `failures` entry is dropped: the twins' fourth check, that the error's field is the detail unescaped, holds 7.3 for the whole set. Refused: that the report lies outside the message's escaping by its nature, since `http-gateway.ts:1157` writes a peer's detail into an error's message; it waits for its test's cost alone. The writer rule stays, with O8's diff named. |
| **O8.** The writer's rule moves an entry the draft does not name.                                                                                                                               | **Accepted.** The detail of 7.3's entry `00 13 00 00 EF BB BF 61`, a leading U+FEFF, is written `﻿`, its value unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **O9.** `examples/hello`'s README prose goes false when its transcript's two lines merge.                                                                                                       | **Accepted.** `examples/hello` prints a `PAYLOAD_INVALID`'s violations through the side's reader, one line, and the README's block and prose move with it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **O10.** 7.7's reason, "break its line or reorder its text", does not cover NUL, BEL, ESC or CSI, and 9.0 is its place.                                                                         | **Accepted.** 7.7 names a terminal's control sequences and cites CWE-150 beside CWE-117. It stays in section 7, beside 7.3's reading and 7.6's reader of a detail. 9.0's rule keeps a side's own error out of the detail it answers, the other direction.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **O11.** No alternative leaves the detail out of the message, as 0034 does for a server's tell.                                                                                                 | **Accepted.** Option 2 weighs it: an error's message is where a person reads why a call failed, which 7.6 gives the detail to, so it keeps the detail, escaped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **O12.** The DevTools item rests on a misreading: the panel shows a failure's detail, never its message.                                                                                        | **Accepted.** What is ahead for DevTools is its detail view and its one-line words, which show the detail raw.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### The second round

Twelve objections were accepted.

| Objection                                                                                                                                                            | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **T1.** The C# side's init main breaks its line on a `json` answer that is a JSON string, which the acceptance does not reach.                                       | **Accepted.** A `json` binding is a `JsonElement`, and `JsonElement.ToString()` writes a string value without its escapes: two lines, ESC and U+202E raw. `Lines` writes a `JsonElement` of kind `String` through `Escaped.Of(element.GetString()!)` and any other value through `Escaped.Of(value.ToString())`, for results and notifications. The acceptance adds a `json`-bound procedure whose stub answers a JSON string, then an object, holding LF, ESC and U+202E: one line each on every side.                                    |
| **T2.** The Rust side's init main and `examples/hello` turn errors into strings with `to_string()` and print them raw, where the rule's type test cannot be applied. | **Accepted.** Each such site goes through the program's `line_of(&error)` while the type is known: `downcast_ref` finds a `RouterError::Failure`, a `CallError::Failure` or a `Failure`, written as it is, and any other error goes through `escaped_of`. `exit_of` and `main` print the string as it is. The Rust side reads a refusal mark as visible ASCII alone (`http/client.rs:372-374`); the rule applies to every error either way.                                                                                                |
| **T3.** The TypeScript and C# mains leave the run's last error to the runtime, which prints a refusal mark's C1 raw.                                                 | **Accepted.** A refused connect's `bead-refusal` field reaches the message with U+009B raw on both sides, and both runtimes print it raw. Each main runs in one `try` whose `catch` writes `<name>: <line>` and exits 1, the TypeScript side in the write's callback. The C# side's init calls catch `Exception`. The acceptance adds a stub that refuses the connect with a field holding 0x9B. An LF through a C# close reason into an exception was not checked; every error the mains print goes through the line function either way. |
| **T4.** 7.7's "the error it raises for that failure" binds the gateway's report, which every side leaves raw.                                                        | **Accepted.** 7.7 reads "into the message of the error that is that failure", and this record names that error on each side. The change that escapes the report widens the clause.                                                                                                                                                                                                                                                                                                                                                         |
| **T5.** Leaving the non-text answers the mains print for later defers what this change owns, and the CHANGELOG's line overclaims.                                    | **Accepted.** `JSON.stringify` and `ToString()` leave DEL, C1, U+2028, U+2029 and the bidi controls raw, so the mains pass that text through the side's function; the Rust side's `{value:?}` escapes the set and stays. The cost, `\"` in every JSON answer a main prints, is named. The CHANGELOG says what holds.                                                                                                                                                                                                                       |
| **T6.** The TypeScript template's import is wrong, and its line function sits in `calls.ts`, which a project without a client lacks.                                 | **Accepted.** `escapedOf` and `FailureError` come from `@francisdesjardins/bead/service`, the generated code's runtime. `main.ts` has its own `lineOf`, and `calls.ts` its `lineOf` in place of `failureOf`; no file is added, so no list of what init writes moves (option 17). The C# side declares `Lines` once in `Program.cs`.                                                                                                                                                                                                        |
| **T7.** The Rust side's text notification never goes through the side's function.                                                                                    | **Accepted.** The notification line uses its binding's `shownOf`, as a result does, so a text notification prints through `escaped_of`.                                                                                                                                                                                                                                                                                                                                                                                                    |
| **T8.** `examples/hello`'s violation line has no form for what 18.7 lets a reader give.                                                                              | **Accepted.** 18.7 leaves a `required` or `message.oneof` violation without words, a `ruleId` of `""` an id, a closing line `{"stopped":true}`, a detail uncounted, and a violation `forKey`. Each has its form, and the acceptance plays one violation of each and compares the three clients' lines byte for byte.                                                                                                                                                                                                                       |
| **T9.** A vector entry cites a file this change rewrites, and another misses a neighbour.                                                                            | **Accepted.** The entry of a `PAYLOAD_INVALID`'s lines is 18.6's example. The entry of the neighbours adds U+007E, below DEL, and U+0020, above C0.                                                                                                                                                                                                                                                                                                                                                                                        |
| **T10.** A surrogate alone passes raw on the TypeScript and C# sides, and the line then carries U+FFFD.                                                              | **Accepted.** The doc comments of `escapedOf` and `Escaped.Of` say a surrogate alone passes as it is and a UTF-8 writer writes U+FFFD for it. Only a locally raised detail or `String(error)` brings one; a peer's detail cannot (7.3), nor a violation's words (17.5). It is not written `\udxxx`, which System.Text.Json refuses (`Payloads.cs:239-240`).                                                                                                                                                                                |
| **T11.** "holds no character that reorders text" claims more than the rule gives.                                                                                    | **Accepted.** The rule keeps U+200E, U+200F, U+061C and every strong right-to-left letter, which change how the neutral characters beside them resolve (UAX #9 §2.6). This record claims no explicit bidirectional formatting character, whose effect outlasts it. 7.7's text makes no such claim.                                                                                                                                                                                                                                         |
| **T12.** A writer's rule by General_Category ties `vectors.json`'s bytes to Python's Unicode data.                                                                   | **Accepted.** Cn changes with each Unicode version: U+2065 is Cn under Unicode 16.0.0. `write_json` takes a fixed table, as its other rules do (option 18).                                                                                                                                                                                                                                                                                                                                                                                |
