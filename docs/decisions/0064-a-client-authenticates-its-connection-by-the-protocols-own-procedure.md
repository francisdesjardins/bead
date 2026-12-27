# 0064. A client authenticates its connection by the protocol's own procedure

Status: accepted

## Context

An application can verify an access token issued by its identity provider. The JWT credential
block takes ES256 and HS256 and holds at most 1,004 bytes. An access token can use another
algorithm, carry more claims, or be opaque. A page's WebSocket and a Worker cannot send an
`ELSEWHERE` credential. An application-defined sign-in gives the application a way to set a
session, with the lifetime and renewal of that session to define on every side.

## Decision

Service 0 defines `authenticate`. A client sends `Bearer <token>` as its payload. The grammar
follows RFC 6750 and the message carries the credential as RFC 7628 does. The client uses TLS
off the machine. The server gives the token to its verifier, reads the claims and announces the
connection's `OPAQUE` session and the milliseconds it has left. That duration follows the
relative expiration of OAuth 2.0. The transport carries the payload on every side.

A client asks for its token on the first call that would use the session, and before the session
ends. A call that supplies its own credential or explicitly supplies none goes directly. A call
that waits counts from its own turn and uses its own timeout and signal. The client never repeats
a call after a refusal. One ask runs at a time, including across a reconnection. The function
receives a signal after ten seconds and runs to its end, as rotation can already have spent its
refresh token. The client asks for a new token at most once a minute while a function supplies
one and the server keeps refusing it.

A connection speaks for one issuer and person. Renewal under that person keeps the token
announced to the client and the subscriptions until the renewed end. A token for another
person closes the client's connection. Ending by issuer and `sub` ends every session of that
person. Ending by issuer and `sid` ends that session alone. Spec 13.6 orders the end of a
subscription whose call answers after its session ended.

| Alternative                                   | Cost                                                                                                                                                 |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Use the JWT credential block                  | Its two algorithms and header budget do not carry all access tokens. Every call sends the token again.                                               |
| Use an application's own procedure            | The three sides need a shared format for the token, the refusal and the time left.                                                                   |
| Use a transport field, subprotocol or URL     | A page and a Worker lack the field. URLs and subprotocols carry the data in diagnostics.                                                             |
| Introduce a new envelope or credential scheme | Every reader changes. A request already has a call id, a timeout, cancellation and a transfer. `OPAQUE` already identifies the connection's session. |
| Authenticate while connecting                 | Applications that connect early ask for a token before any call needs one. Every transport has another state to settle.                              |
| Retry a refusal on behalf of the caller       | Each call can have two lifetimes and counts. The application can decide whether to repeat it.                                                        |

## Consequences

- An HTTP connection token identifies a connection that can speak for a user. Treat it like a session cookie.
- An access token appears in one HTTP payload. An edge that expects an `Authorization` field needs a caller configured to write it on each request.
- A session ends at the end its verifier gives. Revocation can go unseen until then. The application can refuse the person's tokens and end their sessions on the server.
- A client signs in as another person or signs out by reconnecting, which ends calls and subscriptions on the old connection.
- A call that explicitly gives none can run in an authenticated connection's session. Its subscription follows that session's lifetime.
- An unreachable issuer or a failing verifier can be asked once per call. The client bounds requests for a fresh token while the provider still gives one. A provider that ignores its signal and never settles keeps later asks waiting until each call's own timeout.
- A relay's client authenticates leg B only when it makes a call of its own. An application that lends that session makes such a call after connecting.
- A late `NONE` announcement can make a client authenticate again. An authentication always tells the session it opens or renews.
- An enabled provider or verifier declares one procedure in its registry and counts it toward `maximumProcedures`.

## The Tenth Man

The final round checks the design against the session-event and metrics changes. Its decisions
cover refusal order, timers, identity and the lifetime of a session on every side.

| Objection                                                                     | Decision                                                                                                                                       |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A subscription can answer after its authenticated session ends.               | Accepted. Spec 13.6 applies whichever party opened the session.                                                                                |
| An ask that gave nothing consumes the refresh opportunity.                    | Accepted in part. A failed or timed-out ask told to refresh gives that opportunity back. Other failed asks and connection loss keep its count. |
| An overtaken authentication can open another session.                         | Accepted. An earlier authentication settling once the newer session ended leaves the connection anonymous.                                     |
| A relay cannot lend its session before making a call of its own.              | Accepted. Spec 14.7 states when leg B authenticates.                                                                                           |
| A renewal can meet a session past its end before the timer runs.              | Accepted. The session and its subscriptions end before the next session opens.                                                                 |
| The timed credential count includes authenticated sessions.                   | Accepted. Only `authenticatedSessions` counts them.                                                                                            |
| The stacked changes meet at the session read and at the metrics declarations. | Accepted. Authentication uses the request's session as it comes in and declares `0/authenticate` in the registry.                              |
| The surface must expose the access-token provider types on every side.        | Accepted. The option types are exported with their arguments.                                                                                  |
