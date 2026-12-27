# The specification

[`spec.md`](spec.md) says what every implementation of Bead does. If you are writing one, start there.
Two companions go with it, each with a version of its own:

- [`debugging.md`](debugging.md): what a side traces, filters and counts, beside the wire;
- [`transcoding.md`](transcoding.md): what a gateway answers when a procedure is called over HTTP and
  JSON.

If you want to understand the protocol before you read the rules, [beadproto.dev](https://beadproto.dev/)
explains it with diagrams.

## The conformance files

The rest of this folder is data: cases with their expected results, which every implementation reads from
here in its tests. None keeps a copy. A side that passes them behaves like the others on what they cover.

| File                                                       | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`vectors.json`](vectors.json)                             | 663 named vectors in 24 groups: headers and envelopes read and written back to their bytes, the refusals, each with its code, the path a transport's `pathname` writes, or its refusal, the host and the port a transport client reads at its connect, or refuses, a `JWT`'s verdicts, the credentials refused with their told reason, a broker's parcels and the messages refused as parcels, an MQTT 5 PUBLISH counted to its every byte under a bound, the Reason Codes each MQTT 5 acknowledgement's table names, the first byte of each MQTT 5 packet a client reads or refuses, an MQTT 5 CONNECT's flags and properties present, and an AMQP 1.0 message written and counted to its every byte |
| [`conversations.json`](conversations.json)                 | The conversations: envelopes in and out of a server, step by step, over one connection or several, under the limits and pacing each one sets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [`transports.json`](transports.json)                       | 342 cases: what a transport's server does at its edge, over HTTP, over a WebSocket and over a broker, in memory, over MQTT 5 and over AMQP 1.0, the bytes each way, and over a broker what a client's transport does with the parcels its acceptors send, and the brokers the cases over MQTT 5 and AMQP 1.0 play against                                                                                                                                                                                                                                                                                                                                                                             |
| [`clocks.json`](clocks.json)                               | 9 clock cases: what every side's test clock does when a case advances it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| [`durations.json`](durations.json)                         | 36 places that take a duration an application gives a side, by 58 ways, and what each makes of each of 19 inputs: held, at once, never, its default, or refused and why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [`limits.json`](limits.json)                               | 9 limits and 126 cases of their ranges and refusal order, as a router, a server or a client built with its router and the HTTP gateway judge them, the message bound and whole-envelope builds among them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| [`identities.json`](identities.json)                       | 31 procedure names, 28 ids and revisions and 6 procedure kinds, each declared the six ways a side declares, and 8 pairs of names: what a router takes, or refuses and why, as a procedure is declared                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| [`codecs.json`](codecs.json)                               | Payloads read and values written, in `raw`, `text`, `json` and `proto`: the bytes written back, a JSON value in its canonical form, the fields a `proto` payload reads, or refused and why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [`codecs.proto`](codecs.proto)                             | `Probe`, the fixed message the `proto` rows of `codecs.json` read and write, which each side's tests generate with their stock protobuf generator                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| [`debug-filters.json`](debug-filters.json)                 | 52 debug filters, what each reads as and which calls and envelopes it keeps, or why it is refused, and 6 filters given as functions, event by event                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| [`metrics.json`](metrics.json)                             | 24 expositions, the text a registry writes for what it counts, byte for byte, 61 exits of the interop service's server, the series each step moved, and 5 ceilings a registry is made with, taken or refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [`validations.json`](validations.json)                     | 180 verdicts, payloads judged by their message's rules, the violations each gives in their order, and 75 details, what `PAYLOAD_INVALID`'s detail writes and reads                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| [`validations.proto`](validations.proto)                   | the messages the verdicts judge, their rules protovalidate's, which beadc generates every side's validators for                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [`transcoding.json`](transcoding.json)                     | 26 templates, 197 readings, 78 writings, 66 bindings, 45 failures, 10 events and 112 exchanges: what a gateway answers over HTTP of a service's procedures, its routes and its bindings, protobuf's JSON read and written by Bead's mapping, its problems, its streams, and its exchanges over a real socket                                                                                                                                                                                                                                                                                                                                                                                          |
| [`transcoding.proto`](transcoding.proto)                   | the messages and the service the entries play a gateway against, `google.api.http` rules among them, which beadc generates every side's code, route table and document of                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| [`transcoding-required.proto`](transcoding-required.proto) | the messages of `edition = "2023"` that `transcoding.proto` imports, since a `proto3` file declares none of them: fields protobuf requires, `LEGACY_REQUIRED`, at every depth, and a closed enum                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [`interop-blueprint.json`](interop-blueprint.json)         | the interop service's API: its one service, its 19 procedures, each with its kind, its bindings, its admission and its failures, in the builder's blueprint's form                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| [`interop-service.json`](interop-service.json)             | what each procedure of the interop service takes, answers, admits and notifies, by its name; what its relay admits and forwards; and the credentials it verifies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

[`pki/`](pki) holds the test certificates the TLS tests use.

Each case names the clauses of the specification it checks. [`units.txt`](units.txt) lists every clause
and says whether a case checks it, or why none does.

## Changing a file

You never edit a conformance file by hand, except the `.proto` files and the two interop files. Change its
generator in [`generators/`](generators), then run every generator as below.

The generators and `check.py` need Python 3.14 and the packages `requirements.txt` locks. From the root:

```sh
python -m venv .venv    # then activate it: .venv/bin/activate, or .venv\Scripts\Activate.ps1
python -m pip install --require-hashes --only-binary=:all: -r spec/requirements.txt
```

If you changed no case, the generators move nothing:

```sh
python spec/generators/make_vectors.py
python spec/generators/make_conversations.py
python spec/generators/make_transports.py
python spec/generators/make_clocks.py
python spec/generators/make_durations.py
python spec/generators/make_limits.py
python spec/generators/make_debug_filters.py
python spec/generators/make_metrics.py
python spec/generators/make_codecs.py
python spec/generators/make_identities.py
python spec/generators/make_validations.py
python spec/generators/make_transcoding.py
git diff --exit-code -- spec
```

`check.py` then holds everything together:

```sh
python spec/check.py
```

It fails when:

- a file does not follow its schema in [`schemas/`](schemas), or states another version than its document;
- a case cites a clause that does not exist, or a clause has no status in its ledger;
- the text of a clause changed and nobody acknowledged it. Once you have checked that its cases still
  hold, `python spec/check.py --write-units 15.7` acknowledges clause 15.7;
- a count in the table above, or in the [support matrix](../docs/support.md), is not what the files hold;
- a side's tests do not read a file or a group of cases, unless it is listed as ahead for that side;
- an exposition in `metrics.json` is not in Prometheus's text format 0.0.4;
- the interop service's two files disagree.

[`interop-blueprint.json`](interop-blueprint.json) is written by hand.
`python spec/check.py --write-blueprints` puts it in its form: sorted members, two spaces, a final newline.

`make_validations.py` reads Unicode 17.0.0's files, which it downloads once into the temporary folder, at
the pins of `generators/ucd.json`.
