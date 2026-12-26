# Security

## Reporting a vulnerability

Please report it privately, on GitHub: the repository's **Security** tab, then **Report a vulnerability**.
Do not open a public issue for it.

Say what is affected (the protocol, an implementation, `beadc`, the DevTools extension or the demo), how to
reproduce it, and what it lets someone do.

## What to expect

Bead is a personal project, kept at its author's pace. It comes with no warranty (see the
[licence](LICENSE)) and no promise of an answer or a fix by any date. Reports are read. A fix, when there is
one, lands on `develop` and goes out in the next release, for the libraries and for `beadc`'s image. Earlier
releases do not get it.

## What Bead already holds

These are the protections Bead claims. If you find that one does not hold, that is a vulnerability.

- A side limits what a peer can make it hold: calls, connections, transfers, what waits for a socket, and
  the time a request may take. The limits are in section 15.12 of the [spec](spec/spec.md) and in
  [0033](docs/decisions/0033-a-side-bounds-what-a-peer-holds-of-it.md).
- It stops reading a connection whose messages it has not dealt with
  ([0046](docs/decisions/0046-a-router-paces-each-connections-reads-by-what-it-has-not-taken.md)).
- When a server refuses an access, it tells its application, and never shows the credential
  ([0034](docs/decisions/0034-a-server-tells-each-access-it-refuses-never-the-credential.md)).
- Every side's parsers are [fuzzed](docs/maintaining.md#fuzzing) every week.
