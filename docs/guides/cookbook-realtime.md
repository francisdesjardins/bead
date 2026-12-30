# Real-time recipes

These recipes pick up where [the getting-started project](getting-started.md) ends: who may call, how a
resolver signs someone in, whom to notify, what happens when a connection drops, how to test a resolver, how
to watch the server, and how to see a page's calls. They use Bead 0.22.1. Most build on the project's
`StationService` and its C# server over WebSocket. The recipes on sessions and roles use an
[office's service](#the-offices-service), and the one on tests uses [`examples/hello`](../../examples/hello).

> Bead's libraries come from its GitHub release and `beadc` from GitHub's container registry. Nothing is
> on npm, NuGet or crates.io yet ([Installing Bead](installing.md)). The [support matrix](../support.md)
> says what each side has.

## Authenticate with your identity provider's token

An application gives its client an access-token provider and its server a verifier. The provider
is asked on the first call that needs a session, again before its end, and after a refusal. The
verifier returns the token's claims or gives no claims for a token it refuses. A verifier that
cannot reach its issuer reports its own failure by throwing. The call waiting for it gets
`PROCEDURE_FAILED`.

In TypeScript, the application uses `jose`. Give its verifier your issuer's keys and use the same
audience in the library and in Bead. `refused` contains the library's errors for a token that
does not verify, such as `JWTExpired` and `JWTClaimValidationFailed`. Other errors, including a
failed request for keys, reach the router as failures.

```ts
const server = createServer(
  { transport: serverTransport },
  {
    credentials: {
      audiences: [audience],
      verifyAccessToken: async (token) => {
        try {
          return (await jwtVerify(token, keys, { audience, issuer })).payload;
        } catch (reason) {
          if (
            refused.some((each) => {
              return reason instanceof each;
            })
          ) {
            return undefined;
          }

          throw reason;
        }
      },
    },
  }
);

const client = createClient(
  { transport: clientTransport },
  {
    accessToken: ({ refresh, signal }) => {
      return tokens.current({ refresh, signal });
    },
  }
);
```

In C#, the application uses `Microsoft.IdentityModel.JsonWebTokens`. Fetch the issuer's
configuration before validation so that a configuration lookup failure throws. The
configuration manager serves a cached copy once fetched.

```csharp
var server = new Server<string>(serverTransport, new ServerOptions
{
    Credentials = new Credentials
    {
        Audiences = [audience],
        VerifyAccessToken = async (token, cancellationToken) =>
        {
            await parameters.ConfigurationManager.GetBaseConfigurationAsync(cancellationToken);
            var verified = await handler.ValidateTokenAsync(token, parameters);

            return verified.IsValid ? ClaimsOf((JsonWebToken)verified.SecurityToken) : null;
        },
    },
});

var client = new Client<WebSocketTransportClient>(clientTransport, new ClientOptions
{
    AccessToken = async (ask) =>
    {
        return await tokens.Current(ask.Refresh, ask.CancellationToken);
    },
});

static JsonElement ClaimsOf(JsonWebToken token)
{
    using var payload = JsonDocument.Parse(Base64UrlEncoder.DecodeBytes(token.EncodedPayload));

    return payload.RootElement.Clone();
}
```

On the Rust side, the application's verifier can use `jsonwebtoken`. Its `keys.verify` below
returns the checked claims or none and reports an issuer lookup failure as an error.

```rust
let mut credentials = Credentials::default();
credentials.audiences = vec![audience.to_owned()];
credentials.verify_access_token = Some(AccessTokenVerifier::new(move |token, _signal| {
    let keys = Arc::clone(&keys);

    async move { Ok(keys.verify(&token).await?) }
}));

let mut options = ClientOptions::default();
options.access_token = Some(AccessTokenProvider::new(move |ask| {
    let tokens = Arc::clone(&tokens);

    async move { Ok(tokens.current(ask.refresh, ask.signal).await?) }
}));
```

A resolver that needs a signed-in caller uses the server's session admission. The resolver can
read the person's `sub` from its session data. The data is the verifier's claims object in
TypeScript, a `JsonElement` in C#, and a JSON value in Rust. Set the same audience in the verifier
and in Bead's list. When one API has two names, include both. A token issued for another service
opens no session here.

A token cache must honor `refresh`. With MSAL, use `forceRefresh: true`. With Auth0, use
`cacheMode: 'off'`. While the provider keeps giving a token, calls ask for a fresh one at most
once a minute. An ask that fails can be repeated at the next call.

When a provider returns none, a connection that has not authenticated yet stays anonymous. One that
has already authenticated closes, and the call that asked fails. In TypeScript, it fails with
`accessToken gives no token any more: its connection was let go`. Wait for the transport's `close`
event before you call `reconnect`, which is refused while the connection closes.

The session ends at the `exp` the verifier gives. A verifier that accepts a clock-skew allowance
and wants the session to include it gives a later `exp`. An introspection response can omit
`iss`, `sub` and `exp`. Supply the missing values before handing its claims to Bead. A token revoked
before its `exp` goes unnoticed until the session ends, so a sooner `exp` shortens that time.

Call `reconnect` when a person signs in or out. The next request authenticates the new
connection. Reconnecting ends calls and subscriptions on the earlier connection. To sign a
person out of a server, first have the verifier refuse their tokens, then call `endSession` by
issuer and `sub`. A public feed listens for the current person's connection session. Its filters
read that person, and the feed ends with their session. Register it again or keep it on its own
client.

Give a public call or registration `NONE` explicitly to let it go without waiting for
authentication. A client that only answers commands makes a call of its own after connecting
or reconnecting if it needs to authenticate. A custom transport tells the router whether it
is open and closes when the router asks.

Over HTTP, the access token crosses in the authentication payload. An edge that requires
an `Authorization` field on every request can use the TypeScript client's `fetch` or the C#
client's `Handler` to write it. A request through a relay presents the destination's own
credential. If a relay's client lends its authenticated session on leg B, make one call of its
own there after each connect. A forwarded call alone does not start authentication.

## Authenticate calls with a JWT and admission hooks

In Bead each call presents its credential, and the server verifies it and finds the session it belongs to.
A `JWT` travels in the request's own envelope. It is verified as an
access token of RFC 9068's profile, for the audience the server names, by keys you give the server. Each key
has its issuer and one algorithm, `ES256` or `HS256`.

A client outside a browser can also write an `Authorization` header on its WebSocket upgrade. The scheme
`ELSEWHERE` stands for a credential the transport carries like that, beside the envelope.

**The server verifies.** `ServerOptions.Credentials` holds the keys and the audience list. This
compiles against the 0.22.1 packages, beside the getting-started project's `MetricsRegistry`:

```csharp
    public static ServerOptions Options(JsonElement jwk, MetricsRegistry metrics)
    {
        return new ServerOptions
        {
            MetricsRegistry = metrics,
            // * a JWT presented on a call is verified with these keys, for this audience
            Credentials = new Credentials
            {
                Audiences = ["https://station.example.com"],
                Keys =
                [
                    new JwtKey { Issuer = "https://id.example.com", Algorithm = JwtAlgorithm.Es256, Jwk = jwk },
                ],
            },
        };
    }
```

A `JWT` that is expired or does not verify is refused `SESSION_REQUIRED`. A scheme the server was not set up
for is refused `CREDENTIAL_UNSUPPORTED`.

**The `.proto` says who is admitted.** Admission is `none`, `session` (a call in a session), a
`hook` by name, or an `all_of` of several of the last two, set on the file, the service or the procedure,
the nearest winning. An `all_of` asks its rules in the order written, and the first that refuses answers
([several rules](../../builder/README.md#several-rules)). Here is
[`examples/hello`](../../examples/hello)'s procedure that admits by a hook:

```proto
  rpc CountDown(CountDownRequest) returns (CountDownResponse) {
    option (bead.procedure) = {
      id: 2
      notifies: {message: "hello.v1.Tick"}
      admission: {hook: "greeted"}
    };
  }
```

beadc writes a member for each hook into the service's `<Name>Admissions`, and the generated
server class requires every hook its procedures name. hello's C# half gives its hook in the server options
its wiring takes, `Options = HelloResolversOf.ServerOptions(dependencies)`:

```csharp
    public static ServiceServerOptions<HelloProcedures> ServerOptions(Dependencies dependencies)
    {
        return new()
        {
            Admissions = new HelloAdmissions
            {
                Greeted = new AdmissionHook
                {
                    Admits = (request) =>
                    {
                        return dependencies.Greeted.ContainsKey(request.ConnectionHandle);
                    },
                    Detail = "say hello first",
                },
            },
        };
    }
```

**A hook reads the call's session.** A hook is synchronous: it sees the request's connection and
header, never its payload, and its call's session, `request.Session`. A `JWT`'s session data is
its claims set, a `JsonElement`, so a hook admits on a claim. This one compiles against the 0.22.1
packages too:

```csharp
    public static AdmissionHook Operators()
    {
        return new AdmissionHook
        {
            // a JWT's session data is its claims set
            Admits = (request) =>
            {
                return request.Session?.Data is JsonElement claims
                    && claims.TryGetProperty("role", out var role)
                    && role.ValueKind == JsonValueKind.String
                    && role.GetString() == "operator";
            },
            Detail = "operators only",
        };
    }
```

A call a hook refuses is answered `ACCESS_DENIED`, with the hook's `Detail`.

**The client presents.** A TypeScript client gives its default credential as it is built. When a call that
presented it is refused `SESSION_REQUIRED`, the router withdraws it. A call that would present it then fails
before it goes, until the application gives another. From the
[TypeScript side's README](../../implementations/typescript/README.md#credentials):

```ts
const client = createWebSocketClient({ credential: { scheme: CredentialScheme.JWT, token } });

// the call that renews presents none: until a default is given again, a call that would present it fails
client.router.on('credentialWithdrawn', () => {
  void signIn({ credential: { scheme: CredentialScheme.NONE } }).then((renewed) => {
    client.router.credential = { scheme: CredentialScheme.JWT, token: renewed };
  });
});
```

`CredentialScheme` comes from `@francisdesjardins/bead/client`. On the C# side, a client sets
`client.Router.Credential = Credential.Jwt(…)` and listens to `client.Router.CredentialWithdrawn`.

What to know before shipping it:

- **A page presents its `JWT` in the envelope**, never on the upgrade: a page's `WebSocket` writes
  no `Authorization` header, and an upgrade that carries an `Origin` carries no credential.
- **A `JWT` crosses only a secure connection**, TLS or the loopback. Over `ws://` off the loopback
  the call fails before it goes, `DESTINATION_UNREACHABLE`, its token kept.
- **TLS stands in front of the server**: the transport listens in the clear, behind a proxy that
  terminates TLS. A server on the loopback counts as secure; one behind a proxy on the same machine
  that serves the network in the clear says `Secure = false`. Behind a proxy, `TrustedProxies` and
  `UnnamedProxies` say whose `X-Forwarded-For` the server believes
  ([the C# side's README](../../implementations/dotnet/README.md#hosts-origins-and-proxies)).
- A renewed token keeps the subscriptions of its session when it has the same issuer and the same `sid`, or
  the same `sub` where the tokens have no `sid`.

## Open or end a session from a resolver

A connection has one session of its own, which the server opens and ends by its connection handle. A
procedure admitted by `session` takes a call that runs in one, so a resolver that signs someone in
opens the session, and one that signs them out ends it. A connection that authenticated with an
[access token](#authenticate-with-your-identity-providers-token) already has its token's session, and
opening or ending one by its handle fails there.

### The office's service

The recipes on sessions and roles use this service. `signIn` takes any call, `signOut` a call in a
session, and `orderChanged` a call in a session that a hook named `admins` admits: `session` comes first,
so a caller who has not signed in is told to. Here is the service.
[The whole `.proto`](contracts/office/proto/office/v1/office.proto) has its messages too.

```proto
service OfficeService {
  option (bead.service) = {
    id: 2
    revision: 1
    admission: {
      none: {}
    }
    failures: "OfficeFailure"
  };

  // Opens its connection's session, for a name and its password.
  rpc SignIn(SignInRequest) returns (SignInResponse) {
    option (bead.procedure) = {
      id: 1
      failures: ["OFFICE_FAILURE_WRONG_PASSWORD"]
    };
  }

  // Ends its connection's session.
  rpc SignOut(SignOutRequest) returns (SignOutResponse) {
    option (bead.procedure) = {
      id: 2
      admission: {session: {}}
    };
  }

  // Subscribes to the messages people post.
  rpc MessagePosted(MessagePostedRequest) returns (MessagePostedResponse) {
    option (bead.procedure) = {
      id: 3
      notifies: {message: "office.v1.Message"}
    };
  }

  // Subscribes to the orders' changes, for the admins its hook admits.
  rpc OrderChanged(OrderChangedRequest) returns (OrderChangedResponse) {
    option (bead.procedure) = {
      id: 4
      notifies: {message: "office.v1.Order"}
      admission: {
        all_of: {
          rules: [
            {session: {}},
            {hook: "admins"}
          ]
        }
      }
    };
  }
}
```

Its server was written by `beadc init`, whose `main` gives each service to the
[generated wiring](../../builder/README.md#the-wiring).

### The dependencies hold the server's sessions

A resolver reaches the server's sessions through its dependencies. The wiring calls each service's
`server` function once the server is made, with that server, and the dependencies are made there.

In TypeScript, `accounts` being the application's own table:

```ts
// src/dependencies.ts
import type { ISessionManager } from '@francisdesjardins/bead/server';
import type { IAccount, IAccounts } from './accounts.ts';

/** What the resolvers are given. */
export interface IDependencies {
  readonly accounts: IAccounts;
  readonly sessions: ISessionManager<IAccount>;
}
```

```ts
// src/main.ts, in the wiring's services
      office: {
        server: ({ sessions }) => {
          const dependencies: IDependencies = { accounts, sessions };

          return {
            options: officeServerOptionsOf(dependencies),
            resolvers: (office) => {
              return officeResolversOf(dependencies, office);
            },
          };
        },
      },
```

In C#:

```csharp
/// <summary>What the resolvers are given.</summary>
internal sealed class Dependencies(IAccounts accounts, SessionManager<Account> sessions)
{
    public IAccounts Accounts { get; } = accounts;

    public SessionManager<Account> Sessions { get; } = sessions;
}
```

```csharp
// Program.cs, in the wiring's services
Office = new BeadWiringOfficeService<Account>
{
    Server = (server) =>
    {
        var dependencies = new Dependencies(accounts, server.Sessions);

        return new()
        {
            Options = OfficeResolversOf.ServerOptions(dependencies),
            Resolvers = (office) =>
            {
                return OfficeResolversOf.Of(dependencies, office);
            },
        };
    },
},
```

In Rust:

```rust
// src/dependencies.rs
/// What the resolvers are given.
#[derive(Debug)]
pub struct Dependencies {
    /// Where the application keeps its accounts.
    pub accounts: Arc<dyn Accounts>,
    /// The server's sessions.
    pub sessions: SessionManager,
}
```

```rust
// src/main.rs, in the wiring's services
office: WiringOfficeService {
    server: Arc::new(move |server| {
        let dependencies = Arc::new(Dependencies {
            accounts: Arc::clone(&accounts),
            sessions: server.sessions().clone(),
        });

        WiringOfficeOffer {
            options: resolvers::office::server_options(&dependencies),
            resolvers: Box::new(move |office| resolvers::office::resolvers(&dependencies, office)),
        }
    }),
},
```

A server written without the wiring does the same in order: make the server, make the dependencies of its
sessions (`server.sessions`, `server.Sessions`, `server.sessions()`), then offer the service.

### Signing in, and out

`signIn` opens the session before it answers, so the client's next call finds it. `signOut` ends it before it
answers, so its answer tells the client that the session ended
([the specification](../../spec/spec.md#13-sessions), 13.3 and 13.5). In TypeScript:

```ts
// src/resolvers/office/sign-in.ts
import { officeDefiners, OfficeFailures } from '../../../generated/office/v1/office_bead.ts';
import type { IDependencies } from '../../dependencies.ts';

export const signIn = officeDefiners<IDependencies>().signIn(({ accounts, sessions }) => {
  return async ({ connectionHandle, payload }, response) => {
    const account = await accounts.find(payload.name, payload.password);

    if (account === undefined) {
      return response(
        null,
        OfficeFailures.of('WRONG_PASSWORD', 'no account of that name and password')
      );
    }

    // * opened before the answer: the client's next call finds its session
    sessions.set({ ...sessions.create(connectionHandle), data: account });

    return response({});
  };
});
```

```ts
// src/resolvers/office/sign-out.ts
import { officeDefiners } from '../../../generated/office/v1/office_bead.ts';
import type { IDependencies } from '../../dependencies.ts';

export const signOut = officeDefiners<IDependencies>().signOut(({ sessions }) => {
  return async ({ connectionHandle }, response) => {
    // * ended before the answer, which then tells the client so
    sessions.delete(connectionHandle);

    return response({});
  };
});
```

In C#, the two resolvers' bodies:

```csharp
return async (request, response) =>
{
    var account = await dependencies.Accounts.Find(request.Payload.Name, request.Payload.Password);

    if (account is null)
    {
        await response.Fail(OfficeFailures.SignIn.WrongPassword, "no account of that name and password");

        return;
    }

    // * opened before the answer: the client's next call finds its session
    dependencies.Sessions.Set(new Session<Account> { ConnectionHandle = request.ConnectionHandle, Data = account });
    await response.Answer(new SignInResponse());
};
```

```csharp
return async (request, response) =>
{
    // * ended before the answer, which then tells the client so
    dependencies.Sessions.Delete(request.ConnectionHandle);
    await response.Answer(new SignOutResponse());
};
```

In Rust, `accounts.find` gives the account as a `serde_json::Value`, which is what a session holds:

```rust
// src/resolvers/office/sign_in.rs
pub async fn answer(
    given: Given,
    call: ResolverCall<ProtoCodec<SignInRequest>, ProtoCodec<SignInResponse>>,
) -> Result<(), ResolverError> {
    let ResolverCall {
        request, response, ..
    } = call;
    let Dependencies { accounts, sessions } = &*given.dependencies;

    let Some(account) = accounts
        .find(&request.payload.name, &request.payload.password)
        .await
    else {
        return response
            .fail(&OfficeFailures::WRONG_PASSWORD.of("no account of that name and password"))
            .await;
    };

    // * opened before the answer: the client's next call finds its session
    let mut session = sessions.create(request.connection_handle);

    session.data = Some(account);
    sessions
        .set(session)
        .map_err(ResolverError::other)?
        .await
        .map_err(ResolverError::other)?;

    response.answer(SignInResponse::default()).await
}
```

```rust
// src/resolvers/office/sign_out.rs
pub async fn answer(
    given: Given,
    call: ResolverCall<ProtoCodec<SignOutRequest>, ProtoCodec<SignOutResponse>>,
) -> Result<(), ResolverError> {
    let ResolverCall {
        request, response, ..
    } = call;

    // * ended before the answer, which then tells the client so
    given
        .dependencies
        .sessions
        .delete(request.connection_handle)
        .await
        .map_err(ResolverError::other)?;

    response.answer(SignOutResponse::default()).await
}
```

What this gives:

- The client changes nothing. Once `signIn` has answered, a call of that connection which presents no
  credential runs in the session, and `signOut` before it is refused `SESSION_REQUIRED`.
- A hook reads the account as `request.session.data`, and a filter as its subscriber's.
- The connection's subscriptions made with no credential, before the sign-in or after, belong to that
  session. Ending it ends them, and their client hears `SESSION_REQUIRED`.
- A session goes with its connection. A person who reconnects signs in again.
- `signOut` ends the connection's session alone. A call that presents a `JWT` or an `ELSEWHERE` runs in
  that credential's session, which is ended
  [by its identifier](#withdraw-a-role-before-its-token-ends).

**In Rust, a clone of `server.sessions()` holds the server's router**, so it lives as long as the
server's own handle does. Dispose of the server when you are done, `wiring.stop()` or
`server.dispose()`, and its resolvers go with it. What a resolver holds is then dropped, and a drop can
neither fail nor wait. Give a pool to close or a worker to join a method of its own, and call it before
you dispose of the server.

## Choose whom to notify

A resolver is given what its service sends, `OfficeOutbound` here. The application has the same on the
server class. In TypeScript, `{ notify, to, toEach, toOthers }` taken from either:

```ts
await notify.messagePosted(message); // every subscriber
await to(connectionHandle).notify.messagePosted(message); // one connection
await toOthers(connectionHandle).notify.messagePosted(message); // every connection but one
await toEach(room.handles).notify.messagePosted(message); // the connections of a list
await notify.messagePosted(message, { filter: isAdmin }); // those a rule keeps
```

In C#, `office` being the outbound:

```csharp
await office.Notify.MessagePosted(message); // every subscriber
await office.To(connectionHandle).Notify.MessagePosted(message); // one connection
await office.ToOthers(connectionHandle).Notify.MessagePosted(message); // every connection but one
await office.ToEach(room.Handles).Notify.MessagePosted(message); // the connections of a list
await office.Notify.MessagePosted(message, new NotifyOptions { Filter = (subscriber) => { return Roles.IsAdmin(subscriber.Session); } }); // those a rule keeps
```

In Rust, where a notifier takes its options every time:

```rust
let options = NotifyOptions::default();
let admins = NotifyOptions::default()
    .filter(Arc::new(|subscriber| is_admin(subscriber.session.as_deref())));

office.notify().message_posted.notify(message.clone(), &options).await; // every subscriber
office.to(&handle).notify().message_posted.notify(message.clone(), &options).await; // one connection
office.to_others(&handle).notify().message_posted.notify(message.clone(), &options).await; // every connection but one
office.to_each(&room.handles).notify().message_posted.notify(message.clone(), &options).await; // the connections of a list
office.notify().message_posted.notify(message, &admins).await; // those a rule keeps
```

What to know:

- Only connections that subscribed to the procedure are notified, whichever line is used.
- `toOthers` leaves out a connection, never a person. Someone with two pages open has two connections,
  and the second is notified.
- An empty list reaches nobody, and so does a list whose connections have all closed.
- An application that keeps a handle for each person has none for someone who left. Return early:

  ```ts
  const ada = handles.get('ada');

  if (ada === undefined) {
    return;
  }

  await to(ada).notify.messagePosted(message);
  ```

- What `to` gives may be kept, for a stream say, as `watchTelemetry` does in
  [the getting-started project](getting-started.md#the-resolvers). Keep it whole, under a name:
  `const caller = to(connectionHandle)`, then `caller.notify.messagePosted(…)`. Never take its `notify`
  out where the service's own `notify` is in scope: the two have the same type, and one reaches everyone.
- A command waits for one connection's answer, so `to` alone gives one. hello's resolver asks its caller's
  name so, by `to(connectionHandle).command.askName(…)`.

## Notify by role

A filter is asked about each subscriber as the notification goes. It is given the subscriber's
connection handle and its session, so it can keep the admins alone. One function reads the roles, for
the hook that admits the subscription and for the filter alike.

In TypeScript:

```ts
// src/roles.ts
import type { ICallSession } from '@francisdesjardins/bead/server';

// the claim that holds a session's roles
const ROLES_CLAIM = 'roles';

// the `jti` of each credential withdrawn before its end
const withdrawn = new Set<unknown>();

export const withdraw = (jti: string): void => {
  withdrawn.add(jti);
};

export const isWithdrawn = (jti: unknown): boolean => {
  return withdrawn.has(jti);
};

/** A session's roles: none of a credential withdrawn, and none of no session. */
const rolesOf = (session: ICallSession | undefined): readonly unknown[] => {
  const claims = (session?.data ?? {}) as Readonly<Record<string, unknown>>;
  const roles = claims[ROLES_CLAIM];

  return isWithdrawn(claims['jti']) || !Array.isArray(roles) ? [] : roles;
};

/** Whether an admission's request, or a notification's subscriber, is in an admin's session. */
export const isAdmin = ({ session }: { readonly session?: ICallSession | undefined }): boolean => {
  return rolesOf(session).includes('admin');
};
```

```ts
// src/resolvers/office.ts: the hook the .proto names
export const officeServerOptionsOf = (_dependencies: IDependencies): OfficeServerOptions => {
  return {
    admissions: {
      admins: { admits: isAdmin, detail: 'admins only' },
    },
  };
};
```

The hook's `session` may be absent in its type, after a `session` rule too, since a hook may stand elsewhere
without one.

```ts
await notify.orderChanged(order, { filter: isAdmin });
```

In C#, a `JWT`'s session holds its claims as a `JsonElement`, and the connection's own what `signIn` set:

```csharp
// Roles.cs
using System.Collections.Concurrent;
using System.Text.Json;
using Bead;

namespace OfficeServer;

/// <summary>The roles of a session.</summary>
internal static class Roles
{
    // the claim that holds a session's roles
    private const string RolesClaim = "roles";

    // the `jti` of each token withdrawn before its end
    private static readonly ConcurrentDictionary<string, bool> Withdrawn = new();

    /// <summary>Withdraws a token by its <c>jti</c>.</summary>
    public static void Withdraw(string jti)
    {
        Withdrawn[jti] = true;
    }

    /// <summary>Whether a session is an admin's: never a token withdrawn, nor no session.</summary>
    public static bool IsAdmin(CallSession? session)
    {
        // the connection's own session, which signIn opened
        if (session?.Data is Account account)
        {
            return account.Roles.Contains("admin");
        }

        // a JWT's, its claims
        if (session?.Data is not JsonElement claims || !claims.TryGetProperty(RolesClaim, out var roles) || roles.ValueKind != JsonValueKind.Array)
        {
            return false;
        }

        if (claims.TryGetProperty("jti", out var jti) && jti.ValueKind == JsonValueKind.String && Withdrawn.ContainsKey(jti.GetString() ?? ""))
        {
            return false;
        }

        return roles.EnumerateArray().Any((role) =>
        {
            return role.ValueKind == JsonValueKind.String && role.ValueEquals("admin");
        });
    }
}
```

```csharp
// Resolvers/OfficeResolversOf.cs: the hook the .proto names
Admins = new AdmissionHook
{
    Admits = (request) =>
    {
        return Roles.IsAdmin(request.Session);
    },
    Detail = "admins only",
},
```

```csharp
await office.Notify.OrderChanged(order, new NotifyOptions
{
    Filter = (subscriber) =>
    {
        return Roles.IsAdmin(subscriber.Session);
    },
});
```

In Rust, a session's data is a `serde_json::Value` whatever the session:

```rust
// src/roles.rs
use std::collections::HashSet;
use std::sync::{LazyLock, Mutex, PoisonError};

use bead::CallSession;

/// The claim that holds a session's roles.
const ROLES_CLAIM: &str = "roles";

/// The `jti` of each token withdrawn before its end.
static WITHDRAWN: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);

/// Withdraws a token by its `jti`.
pub fn withdraw(jti: &str) {
    WITHDRAWN
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(jti.to_owned());
}

/// Whether a session is an admin's: never a token withdrawn, nor no session.
pub fn is_admin(session: Option<&CallSession>) -> bool {
    let Some(claims) = session.and_then(|session| session.data.as_ref()) else {
        return false;
    };
    let is_withdrawn = claims["jti"].as_str().is_some_and(|jti| {
        WITHDRAWN
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .contains(jti)
    });

    !is_withdrawn
        && claims[ROLES_CLAIM]
            .as_array()
            .is_some_and(|roles| roles.iter().any(|role| role == "admin"))
}
```

The hook gives it `request.session.as_deref()`, and the filter `subscriber.session.as_deref()`.

A subscriber in no session has no `session`, and the function above leaves it out. A procedure admitted
by `none` can have some. A filter that throws notifies nobody.

### Which data the filter reads

It reads the session's data at that moment, which may differ from what the call that subscribed ran
with.

- **A `JWT`'s session** holds the claims of the token that ends last, among the one that opened it and
  those presented while it is kept. Between two that end together, it holds those of the one presented
  last. A token of 24 hours that says `admin` keeps the role until its end, even if every token presented
  after it is shorter and lacks it.
- **A `JWT` a relay verified for a destination alone** gives nothing to a session of the relay, neither
  its data nor its end. One whose audience names the relay's server too counts as if it were
  presented to that server.
- **An `ELSEWHERE`'s session** holds what the verifier made of the credential presented last. Once that
  credential's own end has passed, the session has no data until a call brings its own.
- **The connection's own session** holds what the application set, the account of
  [Open or end a session from a resolver](#open-or-end-a-session-from-a-resolver). On a connection that
  authenticated with an access token, it holds the claims of the last token the server accepted.

### Withdraw a role before its token ends

Ending a session refuses no credential. A token that still holds would open the session anew, so the
application refuses the token first.

For a `JWT`, in two steps:

1. Keep the `jti` of the token withdrawn. [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068#section-2.2)
   requires one in every access token. The hook and the filter both read that list, by the function
   above. The subscriber stops being notified at once, and a new subscription is refused `ACCESS_DENIED`.
2. End the session by its identifier, so that the client is told. Its subscriptions end with
   `SESSION_REQUIRED`.

```ts
withdraw(jti);
await server.router.endSession({ issuer, sub });
```

```csharp
Roles.Withdraw(jti);
await server.Router.EndSession(new SessionIdentifier { Issuer = issuer, Sub = sub });
```

An issuer and a `sub` end every session of that person. Where the tokens have a `sid`, give the issuer and
the `sid` to end that one session. The hook guards the procedures that name it, so give it to each procedure
the role opens.

For an `ELSEWHERE`, in three:

1. The verifier puts in the session's data what the application withdraws by, here its ticket's `id`. The
   hook and the filter read the list, as above.
2. The verifier refuses that credential from then on.
3. End the session by its identifier, the `id` the verifier gave.

```ts
// src/tickets.ts: the server's `credentials`
export const ticketCredentials = (tickets: ITickets): ICredentials => {
  return {
    verify: async (carried, signal) => {
      const ticket = await tickets.find(carried, signal);

      // * a ticket withdrawn is refused from then on
      if (ticket === undefined || isWithdrawn(ticket.id)) {
        return undefined;
      }

      return {
        data: { jti: ticket.id, roles: ticket.roles },
        end: ticket.end,
        id: ticket.id,
      };
    },
  };
};
```

```ts
withdraw(ticket.id); // steps 1 and 2: both read this list
await server.router.endSession({ id: ticket.id });
```

On the C# side the verifier is `Credentials.Verify`, which gives an `ElsewhereSession`.

An application that keeps no list issues tokens of a short life, and a role lasts as long as its token
at most. In the same way, a verifier that gives an `end` bounds how long its data is read.

## Survive a dropped connection

A connection's life, on the client:

- **No reconnection is automatic.** The application asks for one, `client.reconnect(…)`, from the
  transport's `close` event, whose first argument says whether the close was clean. A reconnection
  tries again after 1 s by default, 5 attempts for a transport client; `delay`, `maximumAttempts`,
  `signal` and `tap` change that. On the C# side, `Reconnect` takes `TransportClientReconnectOptions`
  with `Delay`, `MaximumAttempts`, `CancellationToken` and `Tap`.
- **A subscription does not survive its connection.** The client drops its notifications when its
  connection closes or is replaced, and tells each through the services' `dropped` event, whose
  `failure` is `undefined` when the subscription went with its connection. A registration then asks
  anew: the application subscribes again, and reads the state anew.
- **A command resolver stays.** What `station.on('promptOperator', …)` registered answers on the
  new connection too.
- **A peer gone without a word** is dropped by an end that pings. That end pings when the connection has been
  silent for a heartbeat, 30 s by default, and drops it when the answer to its ping does not come within
  another. Each part of a message it reads meanwhile starts that wait again. Timers may run late, so a peer
  that sends nothing more is dropped within four heartbeats at most
  ([the specification](../../spec/spec.md#websocket), 15.3). The C# server pings. A client on the global
  `WebSocket`, in a page or in Node, cannot ping, but it answers the server's.
- **The server closes a connection that breaks its bounds**, and reports it through
  `server.Transport.Error` with the bound and its value:

  | Bound                                                        | Default                                      | Close code |
  | ------------------------------------------------------------ | -------------------------------------------- | ---------- |
  | `MaximumMessageBytes`, a message's size                      | 16,778,240 bytes                             | 1009       |
  | `MaximumMessageFrames`, its frames                           | 16,384                                       | 1008       |
  | `MinimumBodyBytesPerSecond`, its pace                        | 240, once `BodyGracePeriod`, 5 s, has passed | 1008       |
  | `MessageBytesBudget`, what all connections are still sending | 256 MiB                                      | 1013       |

  Past the budget, it closes as few connections as it can, the one whose message holds the most first. Between
  equals, it closes the one whose message began first.

On both sides, the bound on a message is 16,778,240 bytes by default, and a whole number from 64 to
1,073,741,823. A TypeScript client takes it as its transport's option `maximumMessageBytes`, for use
with `ws`; over the global `WebSocket`, its platform's bounds apply. `createWebSocketClient`, which
builds its own router, refuses one below that router's `maximumEnvelopeBytes`, the largest envelope
it takes.

This client, added to the getting-started project as `typescript/src/reconnect.ts`, was run
against its server on port 8080 while that server was killed and started again. It reconnected,
subscribed again, and answered the server's command on the new connection:

```ts
// The cookbook's reconnection recipe, run against the getting-started server while it is killed and
// started again. `node src/reconnect.ts <port>`.

import { errorLineOf, escapedOf } from '@francisdesjardins/bead/client';
import { createWebSocketClient } from '@francisdesjardins/bead/websocket-client';
import type { INotificationRegistration } from '@francisdesjardins/bead/service';
import { StationClient } from '../generated/station/v1/station_bead.ts';

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

// * the run: its last error a line, then exit 1 once it is out
try {
  const port = Number(process.argv[2]);

  await using client = createWebSocketClient();
  const station = new StationClient(client, { windows: { watchTelemetry: 1 } });

  station.on('promptOperator', async (request, response) => {
    say(`client: promptOperator asked "${escapedOf(request.payload.question)}"`);
    await response({ acknowledged: true, note: 'after a reconnection' });
  });

  let registration: INotificationRegistration | undefined;
  let received = 0;
  const second = Promise.withResolvers<void>();

  const watch = async (): Promise<void> => {
    registration = await station.notifications.watchTelemetry(
      { stationId: 'ST-001', samples: 20 },
      (sample) => {
        received += 1;

        if (sample.sequence === 20) {
          say(`client: watchTelemetry reached #20 (${received} received so far)`);
        }
      }
    );
  };

  // * a subscription does not outlive its connection: the client drops it, and says so
  client.services.on('dropped', (procedure, failure) => {
    say(
      `client: dropped ${procedure.procedureName}, ${failure === undefined ? 'with its connection' : 'by the server'}`
    );
    registration = undefined;
  });

  // ! no reconnection is automatic: the application asks for it, then subscribes again
  client.transport.on('close', (clean) => {
    if (!clean) {
      say('client: connection lost, reconnecting');
      client
        .reconnect({ maximumAttempts: 10, signal: AbortSignal.timeout(30_000) })
        .then(async () => {
          say('client: reconnected');
          await watch();
          say('client: subscribed again');

          const status = await station.getStationStatus({ stationId: 'ST-002' });

          say(
            `client: getStationStatus ST-002 answered operatorAnswer="${escapedOf(status.operatorAnswer)}"`
          );
          second.resolve();
        })
        .catch(second.reject);
    }
  });

  await client.connect({ host: '127.0.0.1', port });
  await watch();
  say('client: subscribed');

  await second.promise;
} catch (error) {
  // where the disconnect failed too, why the run did
  const reason: unknown = error instanceof SuppressedError ? error.suppressed : error;

  process.stderr.write(`client: ${errorLineOf(reason)}\n`, () => {
    process.exit(1);
  });
}
```

```text
client: subscribed
client: watchTelemetry reached #20 (20 received so far)
client: dropped watchTelemetry, with its connection
client: connection lost, reconnecting
client: reconnected
client: subscribed again
client: promptOperator asked "Read ST-002's status?"
client: getStationStatus ST-002 answered operatorAnswer="acknowledged: after a reconnection"
client: dropped watchTelemetry, with its connection
```

The last drop comes as the script ends: `await using` disposes the client, and the subscription
goes with its connection.

`INotificationRegistration` comes from `@francisdesjardins/bead/service`. A subscription the
**server** ends is dropped too, with its failure: past its queue's bounds (64 notifications or
1 MiB waiting, the server's pacing limits), it ends `CAPACITY_EXCEEDED`, and the client subscribes
again and reads the state anew.

On the server, a connection's end is its transport's `Close` event. hello's C# half listens to it where its
wiring gives it the server, to forget what it kept for that connection:

```csharp
server.Transport.Close += (_, connectionHandle) =>
{
    dependencies.Greeted.TryRemove(connectionHandle, out var _);
};
```

A server keeps a subscriber's connection and its session, never the request that subscribed it: a
notifier outside a resolver keeps its own map from connection to what each subscribed to. A page
that goes can tell the server at once rather than leave its connection to time out, as Bead's demo
does on `pagehide` with `client.transport.disconnect()`.

## Test a resolver

A resolver takes its dependencies and what its service sends, so a test gives it fake ones. Offer the
service on a server over the in-memory transport, and call it by its own client: nothing listens on a
port, and the call still goes through the service's codecs and its admission. These tests are of
[`examples/hello`](../../examples/hello)'s `sayHello`, which asks its caller's name when it is given none.

In TypeScript, with Node's own test runner:

```ts
// src/resolvers/hello/__tests__/say-hello.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '@francisdesjardins/bead/client';
import { createMemoryTransportClient } from '@francisdesjardins/bead/memory-transport-client';
import { createMemoryTransportServer } from '@francisdesjardins/bead/memory-transport-server';
import { createServer } from '@francisdesjardins/bead/server';
import { HelloClient, HelloServer } from '../../../../generated/hello/v1/hello_bead.ts';
import type { IDependencies } from '../../../dependencies.ts';
import { helloServerOptionsOf } from '../../hello.ts';
import { sayHello } from '../say-hello.ts';

void test('sayHello asks the name it is not given', async () => {
  const dependencies: IDependencies = { greeted: new Set() };
  const memory = createMemoryTransportServer();
  await using server = createServer({ transport: memory });
  const hello = new HelloServer(helloServerOptionsOf(dependencies));

  hello.on('sayHello', sayHello(dependencies, hello));
  hello.offer(server);
  await memory.start();

  const client = createClient({ transport: createMemoryTransportClient() });
  const caller = new HelloClient(client);

  caller.on('askName', (_request, response) => {
    return response({ name: 'Ada' });
  });
  await client.connect({ server: memory });

  const { greeting } = await caller.sayHello({ name: '' });

  assert.equal(greeting, 'Hello, Ada!');
  assert.equal(dependencies.greeted.size, 1);
});
```

In C#, with xUnit. hello's resolvers are `internal`, so its project needs an `InternalsVisibleTo` item that
names the test project's assembly:

```csharp
using System.Collections.Concurrent;
using Bead;
using Hello.Resolvers;
using Hello.Resolvers.Hello;
using Hello.V1;
using Xunit;

namespace Hello.Tests;

public sealed class SayHelloTests
{
    [Fact]
    public async Task Asks_the_name_it_is_not_given()
    {
        var dependencies = new Dependencies(new ConcurrentDictionary<string, bool>());
        await using var memory = new MemoryTransportServer();
        await using var server = new Server<string>(memory);
        var hello = new HelloServer(HelloResolversOf.ServerOptions(dependencies));

        hello.On(HelloProcedures.SayHello, SayHello.Of(dependencies, hello.Outbound));
        hello.Offer(server);
        await memory.Start();

        await using var client = new Client<MemoryTransportClient>(new MemoryTransportClient());
        var caller = new HelloClient(client);

        caller.On(HelloProcedures.AskName, async (request, response) =>
        {
            await response.Answer(new AskNameResponse { Name = "Ada" });
        });
        await client.Connect(new MemoryTransportClientConnectOptions { Server = memory });

        var answer = await caller.SayHello(new SayHelloRequest());

        Assert.Equal("Hello, Ada!", answer.Greeting);
        Assert.Single(dependencies.Greeted);
    }
}
```

In Rust, in a module beside the resolver, with tokio's `macros` and `rt` as features of a development
dependency:

```rust
// src/resolvers/hello/say_hello/tests.rs
use std::error::Error;
use std::sync::Arc;

use bead::{
    Client, ClientOptions, MemoryTransportClient, MemoryTransportClientConnectOptions,
    MemoryTransportClientOptions, MemoryTransportServer, MemoryTransportServerOptions,
    RequestOptions, Server, ServerOptions,
};

use crate::dependencies::{Dependencies, locked};
use crate::generated::messages::hello::v1::{AskNameResponse, SayHelloRequest};
use crate::generated::services::hello::v1::{HelloClient, HelloClientOptions, HelloServer};
use crate::resolvers::hello::{resolvers, server_options};

#[tokio::test]
async fn asks_the_name_it_is_not_given() -> Result<(), Box<dyn Error>> {
    let dependencies = Arc::new(Dependencies::default());
    let memory = MemoryTransportServer::new(&MemoryTransportServerOptions::default())?;
    let server = Server::new(Arc::new(memory.clone()), &ServerOptions::default())?;
    let hello = HelloServer::new(&server_options(&dependencies))?;

    hello.on(resolvers(&dependencies, &hello.outbound()))?;
    hello.offer(&server)?;
    memory.start().await?;

    let transport = MemoryTransportClient::new(&MemoryTransportClientOptions::default())?;
    let client = Client::new(Arc::new(transport), &ClientOptions::default())?;
    let caller = HelloClient::new(&client, &HelloClientOptions::default())?;

    caller.on_ask_name(|_request, response| {
        response.answer(AskNameResponse {
            name: "Ada".to_owned(),
            ..AskNameResponse::default()
        })
    })?;
    client
        .connect(&MemoryTransportClientConnectOptions::new(memory))
        .await?;

    let answer = caller
        .request()
        .say_hello
        .call(SayHelloRequest::default(), &RequestOptions::default())?
        .await?;

    assert_eq!(answer.greeting, "Hello, Ada!", "the name asked is greeted");
    assert_eq!(
        locked(&dependencies.greeted).len(),
        1,
        "the caller is greeted once"
    );

    server.dispose().await?;

    Ok(())
}
```

**A fake in place of the caller.** In TypeScript and C#, `HelloOutbound` is an object of plain
functions, so a test can write one, and check what a resolver sends without a client that answers its
commands:

```ts
const notify: HelloOutbound['notify'] = {
  countDown: () => {
    return Promise.resolve();
  },
};

/** What HelloService sends, its caller's name always Ada. */
const fake: HelloOutbound = {
  notify,
  to: () => {
    return {
      command: {
        askName: () => {
          return Promise.resolve({ $typeName: 'hello.v1.AskNameResponse', name: 'Ada' });
        },
      },
      notify,
    };
  },
  toEach: () => {
    return { notify };
  },
  toOthers: () => {
    return { notify };
  },
};

hello.on('sayHello', sayHello(dependencies, fake));
```

```csharp
var notify = new HelloNotifiers
{
    CountDown = (tick, options) =>
    {
        return Task.CompletedTask;
    },
};
var fake = new HelloOutbound
{
    Notify = notify,
    To = (connectionHandle) =>
    {
        return new()
        {
            Command = new HelloCommands
            {
                AskName = (request, options) =>
                {
                    return Task.FromResult(new AskNameResponse { Name = "Ada" });
                },
            },
            Notify = notify,
        };
    },
    ToEach = (connectionHandles) =>
    {
        return new() { Notify = notify };
    },
    ToOthers = (connectionHandle) =>
    {
        return new() { Notify = notify };
    },
};

hello.On(HelloProcedures.SayHello, SayHello.Of(dependencies, fake));
```

In Rust, what a service sends comes from its server class, so a test uses the client.

## Expose Prometheus metrics from .NET

Bead counts calls and notifications into a registry you give it, and opens no port: the
application serves the text where it likes. The getting-started host gives the server a
`MetricsRegistry` and serves it from a small ASP.NET Core application on a port of its own:

```csharp
var metrics = new MetricsRegistry();

var server = new WebSocketServer<string>(new WebSocketServerOptions
{
    Server = new ServerOptions { MetricsRegistry = metrics },
    Transport = new WebSocketTransportServerOptions
    {
        // ! a page's upgrade is refused 403 unless its Origin is the server's own or one listed here,
        // exactly; a client outside a browser sends none
        Origins = ["http://localhost:5173"],
    },
});
```

```csharp
// * Bead opens no port for its metrics: the application serves the registry's text where it likes
var builder = WebApplication.CreateSlimBuilder();

builder.WebHost.UseUrls("http://127.0.0.1:0");
// its first line on the standard output is the ports', not the host's log
builder.Logging.ClearProviders();
builder.Services.AddHostedService(_ =>
{
    return new StationSocket(server.Transport, new TransportServerStartOptions
    {
        Address = "127.0.0.1",
        FindOpenPort = true,
    });
});

var application = builder.Build();

application.MapGet("/metrics", () =>
{
    var exposition = metrics.Exposition();

    return Results.Text(exposition.Text, exposition.ContentType);
});
```

Register [the walkthrough's hosted service](getting-started.md#the-host) with the app. ASP.NET Core
starts and stops the Bead listener with the host. Call `await application.StartAsync()` to start both
listeners before printing their ports, then `await application.WaitForShutdownAsync()` to let the host
handle shutdown. In an ASP.NET Core app you already have, map `/metrics` on that app.

ASP.NET Core comes with the `FrancisDesjardins.Bead.Transport.WebSockets` package, which references
its framework, so a `Microsoft.NET.Sdk` project needs no package for it. Such a project writes its `using`
lines itself: `Microsoft.AspNetCore.Builder`, `.Hosting` and `.Http`, `Microsoft.Extensions.Logging` for
`ClearProviders`, and `Microsoft.Extensions.DependencyInjection` and `.Hosting` for the hosted service.

`Exposition()` gives the text in Prometheus's text format 0.0.4 with its content type,
`text/plain; version=0.0.4; charset=utf-8`, which a Prometheus 3 scrape requires. The walkthrough's
host binds `http://127.0.0.1:0`, a free port on the loopback drawn at each start, which its first
line reports; a deployment gives `UseUrls` the fixed address its Prometheus scrapes.

Every sample identifies the procedure by `rpc_method`, such as `1/echo`. A router uses `_OTHER`
for a procedure it has no declaration for. A call or subscription end has `rpc_status_code`,
with `OK` for a result. `error_type` identifies an error for the role that counts it.
The duration histograms add `rpc_system_name="bead"`. Counters and the results' histograms start at 0.
Each other histogram appears as its first call ends.

| Family                                    | Counts                                          |
| ----------------------------------------- | ----------------------------------------------- |
| `bead_client_call_handled_total`          | Ends of calls made                              |
| `bead_client_call_started_total`          | Calls made                                      |
| `bead_client_subscriptions_dropped_total` | Subscriptions dropped at the side that hears    |
| `bead_notifications_heard_total`          | Notifications heard                             |
| `bead_notifications_sent_total`           | Notifications sent or failed                    |
| `bead_server_call_handled_total`          | Ends of calls answered                          |
| `bead_server_call_started_total`          | Calls answered                                  |
| `bead_server_subscriptions_dropped_total` | Subscriptions dropped at the side that notifies |
| `rpc_client_call_duration_seconds`        | Durations of calls made                         |
| `rpc_server_call_duration_seconds`        | Durations of calls answered                     |

A server's commands count among calls made. What is under way is the started count less the
handled counts for the same role and method.

```yaml
scrape_configs:
  - job_name: hello
    static_configs:
      - targets: ['127.0.0.1:9464']

rule_files:
  - bead.rules.yml
```

For an application that has a `/metrics` already, whose other libraries write there, the same job has two targets:

```yaml
scrape_configs:
  - job_name: hello
    static_configs:
      # Bead's text
      - targets: ['127.0.0.1:9464']
        labels: { __metrics_path__: /metrics/bead }
      # what the application's other libraries write
      - targets: ['127.0.0.1:9464']
    relabel_configs:
      - { source_labels: [__metrics_path__], target_label: metrics_path }

rule_files:
  - bead.rules.yml
```

```yaml
groups:
  - name: bead
    rules:
      # more than 5 % of a procedure's calls failed at the server, for 10 minutes
      - alert: BeadCallsFailing
        expr: |
          sum by (job, rpc_method) (rate(bead_server_call_handled_total{rpc_method!="_OTHER", error_type!=""}[5m]))
            /
          sum by (job, rpc_method) (rate(bead_server_call_handled_total{rpc_method!="_OTHER"}[5m]))
            > 0.05
        for: 10m
        annotations:
          summary: '{{ $labels.rpc_method }} fails {{ $value | humanizePercentage }} of its calls'

      # the same share over an hour: a burst between two scrapes, or a procedure called now and then
      - alert: BeadCallsFailedInTheHour
        expr: |
          sum by (job, rpc_method) (increase(bead_server_call_handled_total{rpc_method!="_OTHER", error_type!=""}[1h]))
            /
          sum by (job, rpc_method) (increase(bead_server_call_handled_total{rpc_method!="_OTHER"}[1h]))
            > 0.05
        annotations:
          summary: '{{ $labels.rpc_method }} failed {{ $value | humanizePercentage }} of its calls in the last hour'

      # more than 25 % of a procedure's calls given up by their callers, or refused for want of room
      - alert: BeadCallsNotServed
        expr: |
          sum by (job, rpc_method) (rate(bead_server_call_handled_total{rpc_method!="_OTHER", rpc_status_code=~"cancelled|closed|CAPACITY_EXCEEDED"}[5m]))
            /
          sum by (job, rpc_method) (rate(bead_server_call_handled_total{rpc_method!="_OTHER"}[5m]))
            > 0.25
        for: 10m
        annotations:
          summary: '{{ $labels.rpc_method }} has {{ $value | humanizePercentage }} of its calls given up or refused for want of room'

      # a sample of the application's own families that the text could not carry, in the last ten minutes
      - alert: BeadSamplesLeftOut
        expr: max_over_time(bead_exposition_samples_left_out[10m]) > 0
        annotations:
          summary: '{{ $labels.family }} had up to {{ $value }} samples left out of a scrape'

  # for a relay alone: put its job in place of `relay`. A server that relays nothing counts a call that
  # names a destination under the same labels
  - name: bead-relay
    rules:
      # more than 5 % of the calls it sent on ended with no answer, or found no room
      - alert: BeadRelayLosingCalls
        expr: |
          sum by (job) (rate(bead_client_call_handled_total{job="relay", rpc_method="_OTHER", rpc_status_code=~"cancelled|closed|error|timeout|CAPACITY_EXCEEDED"}[5m]))
            /
          sum by (job) (rate(bead_client_call_handled_total{job="relay", rpc_method="_OTHER"}[5m]))
            > 0.05
        for: 10m
        annotations:
          summary: '{{ $labels.job }} got no answer or found no room for {{ $value | humanizePercentage }} of the calls it sent on'

      # more than 5 % of the calls it was sent failed at it, behind it, or on the way
      - alert: BeadRelayCallsFailing
        expr: |
          sum by (job) (rate(bead_server_call_handled_total{job="relay", rpc_method="_OTHER", rpc_status_code=~"DESTINATION_LOST|DESTINATION_UNKNOWN|DESTINATION_UNREACHABLE|PROCEDURE_FAILED"}[5m]))
            /
          sum by (job) (rate(bead_server_call_handled_total{job="relay", rpc_method="_OTHER"}[5m]))
            > 0.05
        for: 10m
        annotations:
          summary: '{{ $labels.job }} fails {{ $value | humanizePercentage }} of the calls it is sent to relay, or finds no destination for them'
```

- Bead's text has a path of its own, `/metrics` here. An application that has a `/metrics` already gives Bead's another
  path, `/metrics/bead`, and the job a second target for it. Both stay under one `job`, so one query counts Bead's
  calls beside gRPC's, and the label `metrics_path` tells their two `up` apart.
- If nothing else in the process writes `rpc_client_call_duration_seconds` or `rpc_server_call_duration_seconds`, an
  application can append Bead's text to its own instead. If a library does write one of them, Prometheus still takes
  every series, but a strict reader such as `promtool check metrics` refuses the text.
- The handled counters are written from 0, so they hold a first failure, and a burst between two scrapes. A failure's
  histogram begins at its first count, and a `rate` over it misses what that scrape already held.
- `BeadCallsFailing` wants a steady rate. A single burst leaves the five minutes it reads before its ten are over, and
  a procedure called every ten minutes never fills them. `BeadCallsFailedInTheHour` reads both, once they pass 5 % of
  the hour's calls, and stays up until they are an hour old: a burst of 500 passes on 150 calls a minute, and on 170 it
  does not. On a procedure called a few times an hour, one failure raises it.
- The alerts group by `job` too: `1/echo` is service 1 of one contract, and another application has its own.
- The first two alert on the server's own errors.
- No alert sees a call to a procedure or a service the server has no resolver for: it counts `PROCEDURE_UNKNOWN` or
  `SERVICE_UNKNOWN` under `_OTHER`, which any caller can raise. A client released before its server is one cause. For a
  resolver forgotten, the application reads `ProceduresWithoutResolver()` as it starts.
- `BeadCallsNotServed` is for a server that hangs or is full. A caller that times out sends a cancel, and one that hangs
  up, at the HTTP gateway say, closes its connection, so a slow procedure shows as `cancelled` and `closed`. So do a
  page that cancels its requests as its user types and one left in the middle of a call: set the share by what a
  procedure's callers do. On a side open to callers it does not know, a stranger can raise it, since a call past the
  connection's bound is refused before its credential is read and a cancel needs none.
- `BeadSamplesLeftOut` reads the families you declare, below. The gauge says how many samples each lost, not which. One
  or a few are a counter under 0, or one series handed twice. A label misspelt costs a family every sample: its series
  end, the alerts that read them end with them, and `up` stays 1. The gauge is 0 for a family that lost none, so a
  family with no series there is one your endpoint does not hand.
- The last two are for a server that relays, whose relayed calls all count under `_OTHER`. Put the relay's job in place of
  `relay`, and leave the group out where nothing relays: a server that relays nothing answers a call that names a
  destination `DESTINATION_UNKNOWN`, before it reads any credential, and counts it under the same labels, so one stray
  call a minute would raise the second alert.
- `BeadRelayLosingCalls` reads the calls the relay sent on that got no answer, and those that found no room. A
  connection takes `maximumAnsweringCalls` calls at once, 64 by default, and the relay refuses the others before they
  go. Where a destination is slower than its load, or hangs under it, those refusals can be nearly all the alert reads.
  The client a destination is registered through has to be given the registry too. On the default admission a stranger
  reaches these calls only with a token that names the destination's audience, which the relay forwards unverified.
- That alert counts the callers that cancel. Its share is low because it is taken over every destination, where a high
  one would hide one destination in five that hangs. Raise the 5 % where callers cancel, on a page that searches as its
  user types, say.
- `BeadRelayCallsFailing` reads the calls the relay was sent: a destination gone, lost during the call or never
  registered, a result too large for a leg, and a destination's own `PROCEDURE_FAILED`. A stranger can raise it with a
  made-up token, or hide a fault under calls to no service.
- Both read the relay as a whole, since no label names a destination: one gone among forty is 2.5 % of the calls and
  raises neither. The relay's gauges count it. An application declares a gauge for
  `gauges.Router.Counts["closedDestinations"]` as it does for its connections, below. That count is
  of the destinations on the relay's own connections. One registered through a client is never in it.
- A client's own ratio does not see a result its caller could not decode: the call failed for its caller, and counts
  `OK`. A client on an old contract is the usual cause, and the trace tells the failure.
- If you set a `sample_limit`, add up 419 for each procedure answered, 661 for each one made, 28 for each one
  that notifies, 27 for each notification registered, and 1,300. That is the most a side writes. Past the limit,
  Prometheus drops the whole scrape. The series of the families you declare come on top, and the registry
  bounds none of them.
- `maximumProcedures` bounds the procedures a side declares, and never what its callers do. On a side that takes
  `JWT` and is open to callers it does not know, one with no valid credential can bring each procedure from 4.5 KB of
  text to about 19 KB. On Node, nothing else runs while that text is written.
- What is under way:
  `bead_server_call_started_total - sum without (error_type, rpc_status_code) (bead_server_call_handled_total)`.
- Where an application merges the two texts itself, it keeps one `# HELP` and one `# TYPE` line for each
  `rpc_*` family. The two libraries' help can differ.

What a dashboard reads:

| Asked                                                           | From                                                                                                                                                                                                 |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| calls a second, by procedure                                    | `rate(bead_server_call_started_total[5m])`                                                                                                                                                           |
| failures, and why                                               | `bead_server_call_handled_total` by `rpc_status_code`; `error_type!=""` for the server's own                                                                                                         |
| durations of the results                                        | `histogram_quantile` over `rpc_server_call_duration_seconds_bucket{rpc_system_name="bead", rpc_status_code="OK"}`; it leaves out every call its caller gave up on, so a slow procedure can look fast |
| durations, the calls given up on included                       | the same over `rpc_system_name="bead", rpc_status_code=~"OK\|cancelled\|closed"`; it takes in quick cancels too                                                                                      |
| calls under way                                                 | the difference above                                                                                                                                                                                 |
| notifications, subscriptions lost                               | `bead_notifications_*_total`, `bead_*_subscriptions_dropped_total`                                                                                                                                   |
| samples of your own families left out                           | `bead_exposition_samples_left_out`, by `family`                                                                                                                                                      |
| whether the server is up                                        | Prometheus's own `up`                                                                                                                                                                                |
| its connections and its sessions, a relay's destinations closed | no family: its gauges, below                                                                                                                                                                         |
| its open subscriptions                                          | nothing: a client's cancel counts nowhere                                                                                                                                                            |

The two rows of durations select Bead's series by `rpc_system_name`. A library that follows gRPC's page writes the same
families in 41 other bounds, and a quantile over the sum of the two systems' buckets is neither's: with Bead at 45 ms and
gRPC at 70 ms, it reads 90.

The connections and the sessions are in `await server.Gauges()`. An application declares a gauge for each on the
registry, under names of its own, and hands their samples to `Exposition`, which writes them with Bead's families:

```csharp
// * declared once, as the application starts, under its own names: bead_ and rpc_ are Bead's
var connections = metrics.DeclareGauge("hello_connections", new MetricFamilyOptions { Help = "The connections the server holds." });
var sessions = metrics.DeclareGauge("hello_sessions", new MetricFamilyOptions { Help = "The sessions the server holds." });

application.MapGet("/metrics", async () =>
{
    var gauges = await server.Gauges();
    var held = gauges.Sessions.Counts["sessions"] + gauges.Router.Counts["authenticatedSessions"];
    var exposition = metrics.Exposition([
        new MetricReading { Family = connections, Samples = [new MetricSample { Value = gauges.Transport.Counts["connections"] }] },
        new MetricReading { Family = sessions, Samples = [new MetricSample { Value = held }] },
    ]);

    return Results.Text(exposition.Text, exposition.ContentType);
});
```

The text passes `promtool check metrics`.

The registry reads what it is handed and keeps none of it. The endpoint can wait for what it reads first, as it does
here for the gauges, and it answers for an error it meets on the way. A family with labels, such as a sensor's state by
its name, declares them as `LabelNames`, and each sample gives them their values.

`await server.Health()` gives the verdict on the server's gauges, its `Status`
`HealthStatus.Pass`, `Warn` or `Fail`, and `await server.Gauges()` the gauges themselves, which
the application serves at a `/health` of its own; the library opens no endpoint for either.

The WebSocket transport's own gauges are among them: `connections`, `largestAddressConnections`,
`unsentBytes`, `largestUnsentBytes`, and `messageBytes`, the bytes of the messages still arriving,
whose ceiling is `MessageBytesBudget`. They are gauges, not Prometheus families. A host can read
them from its transport too, here once a signal has come, before it stops:

```csharp
// the transport's gauges, beside the metrics: messageBytes is what messages partway hold, under
// MessageBytesBudget; no Prometheus family carries it
var gauges = server.Transport.Gauges();

Console.Error.Write($"server: gauges messageBytes={gauges.Counts["messageBytes"]} of {gauges.Ceilings["messageBytes"]}, connections={gauges.Counts["connections"]}\n");
```

Once its clients have gone, it prints:

```text
server: gauges messageBytes=0 of 268435456, connections=0
```

A TypeScript client or server counts alike: `createMetricsRegistry()`, from
`@francisdesjardins/bead/client` or `/server`, given as `metricsRegistry`, and `exposition()`
gives `{ contentType, text }`
([Debugging and metrics](../../implementations/typescript/README.md#debugging-and-metrics)). It declares families of
its own with `declareGauge` and `declareCounter`, and hands their samples to `exposition`. A Rust one does so with
`declare_gauge`, `declare_counter` and `exposition_with`
([Debugging and metrics](../../implementations/rust/README.md#debugging-and-metrics)).

## Inspect a page's client in Chrome's DevTools

Bead's DevTools extension adds a **Bead** panel to Chrome's DevTools, which shows each client a
page builds: its calls and their envelopes, the server's commands among them, its subscriptions
and their credit, and what its metrics registry counts. It is installed from the
[Chrome Web Store](https://chromewebstore.google.com/detail/bead-devtools/pdlhlgpjgmcckfahnhmankffnpjkgplc).

The release attaches no extension. To run the panel of the same release as the page's runtime,
build it from Bead's sources at the release's tag:

```sh
git clone --branch v0.22.1 https://github.com/francisdesjardins/bead bead-source
cd bead-source/implementations/typescript
node .yarn/releases/yarn-4.18.1.cjs install --immutable
node .yarn/releases/yarn-4.18.1.cjs devtools:build   # unpacked, into devtools/dist/
```

Yarn 4 is vendored under `.yarn/releases/`; where `yarn` is installed, `yarn install --immutable`
and `yarn devtools:build` are the same. The extension's manifest names the package's version,
0.22.1. Then, in Chrome, open `chrome://extensions`, turn on developer mode, choose
**Load unpacked**, and pick `devtools/dist/`.

The panel shows what came after it opened, and the getting-started page makes its calls as it
loads: open DevTools on the page, show the Bead tab, then reload the page. The panel's views:

- **Calls**: a row a call, a command the server made read the right way round; a
  `PAYLOAD_INVALID`'s violations as a table, a row each with its field, its rule and its bounds; a
  subscription keeps its last 50 notifications.
- **State**: what the client's connection held at a moment, the subscriptions and their credit
  among it.
- **Timeline**: every call on one axis of time, a notification a ring, a credit a tick.
- **Metrics**: what the client's registry counts. A client given none says so; one is given
  as its `metricsRegistry` option, made by `createMetricsRegistry()`.
- **Broker**: each broker participant the page builds. The getting-started page builds none.
- **Wire**: for a page whose clients announce nothing, the HTTP transport's exchanges, read with
  the package's codec.

What to know:

- A client built in a page announces itself to the panel unless its options say
  `devtools: false`; a client that announces builds nothing for the panel until one opens.
- Update DevTools to 0.22 before you upgrade the page it inspects. An older panel misreads the page's
  metrics. If the Chrome Web Store has an older version, build the panel from Bead's sources, as above.
- A page opened before the extension was installed shows nothing until it reloads, which the
  panel offers. A page whose hook is older than the panel shows a notice to reload the extension.
- On a page, the panel reads the TypeScript clients. A server shows through the calls they make and
  answer, or by a debugging point of its own, below.
- The extension is Chrome's; Firefox's is ahead.

For traces outside the panel, a client's `client.services.on('debug', …)` and its router's
`client.router.on('debug', …)` tell each call's steps and envelopes, kept by `filterDebug` and
`filterEnvelopeDebug`. On the C# side, `server.Services.Debug` takes a listener kept by
`DebugFilters.FilterDebug`, and `server.Router.Debug` one kept by `DebugFilters.FilterEnvelopeDebug`
([Debugging and metrics](../../implementations/typescript/README.md#debugging-and-metrics)).

## Inspect a server in Chrome's DevTools

The same panel shows a process that serves Bead: its calls and envelopes, the connections it holds and
what its metrics registry counts. The application starts a debugging point, a Bead server of its own,
and registers what the point shows. Start it where you debug, behind a setting of yours. The token is 32
characters at least, and the application reads it from its environment or from a file:

```ts
import {
  createDebuggingPoint,
  createDebugSources,
  serverDebugSourceOf,
} from '@francisdesjardins/bead/debugging-point';

const sources = createDebugSources();

sources.register(
  serverDebugSourceOf(server, {
    exposition: () => {
      return metrics.exposition().text;
    },
    name: 'greeter',
  })
);

const point = createDebuggingPoint(sources, { token });

await point.transport.start({ port: 9230 });
```

```csharp
var sources = new DebugSources();

sources.Register(ServerDebugSource.Of(server, new DebugSourceOptions
{
    Exposition = () =>
    {
        return metrics.Exposition().Text;
    },
    Name = "greeter",
}));

await using var point = DebuggingPoint.Create(sources, new DebuggingPointOptions { Token = token });

await point.Transport.Start(new TransportServerStartOptions { Port = 9230 });
```

```rust
let sources = DebugSources::new();
let mut shown = DebugSourceOptions::new("greeter");
shown.exposition = Some(Arc::new(move || Some(metrics.exposition().text)));

sources.register(server_debug_source_of(server.server(), &shown));

let point = create_debugging_point(&sources, &DebuggingPointOptions::new(&token))?;
let mut start = TransportServerStartOptions::default();
start.port = Some(9230);

point.transport().start(&start).await?;
```

In DevTools, on any page, open **Server** in the panel's status bar, give the port and the token, and
connect. **Back to the page** returns to the page's own clients.

What to know:

- One point shows a whole process. Register each server, each client and each broker participant under a
  name, as `clientDebugSourceOf` and `participantDebugSourceOf` do in TypeScript.
- `exposition` gives the text your metrics endpoint gives. Where the endpoint hands samples of your own
  families, hand the same ones here, by the function the endpoint calls: `metrics.exposition(readings()).text`.
  Without `exposition`, the Metrics view has nothing to show for that source.
- The point listens to nothing until a panel reads it, and stops 10 seconds after the last read.
- A record holds no payload. It holds an error's message and a connection's handle, which can hold its
  peer's address: whoever has the token reads both.
- An extension loaded unpacked has an id of its own. Give its origin, `chrome-extension://` and the id, in
  the point's `origins`.

### From a container

A container publishes a port of the address its process listens on, so the point listens on `0.0.0.0`
there, and Compose publishes it on the host's loopback alone. Keep the lines in an override file, which
only a developer's machine loads:

```yaml
# compose.debug.yaml: docker compose -f compose.yaml -f compose.debug.yaml up
services:
  greeter:
    environment:
      DEBUGGING_TOKEN_FILE: /run/secrets/debugging-token
    ports: ['127.0.0.1:9230:9230']
    secrets: [debugging-token]

secrets:
  debugging-token:
    file: ./debugging-token
```

The other containers of its networks reach the point too, and the token is what stops them. A container
that is only on an `internal: true` network publishes no port. The override can add a second network that
is not internal, which gives that container a way out as well, or a small relay container on both
networks, which publishes the port and forwards it.

### A server you cannot reach

A server can send its calls out instead. A `debug` listener makes each finished call an OpenTelemetry
span and posts it to a collector as OTLP over HTTP, in JSON. The collector sits on the server's network and
the server opens no port:

```ts
const spans: object[] = [];
const attribute = (key: string, value: string) => {
  return { key, value: { stringValue: value } };
};

server.services.on('debug', (error, step) => {
  // the step that ends a call holds its start and its duration
  if (step.duration === undefined) {
    return;
  }

  const start = BigInt(step.startedAt) * 1_000_000n;

  spans.push({
    attributes: [attribute('rpc.method', `${step.serviceId}/${step.procedureName}`)],
    endTimeUnixNano: String(start + BigInt(step.duration) * 1_000_000n),
    kind: 2,
    name: `${step.serviceId}/${step.procedureName}`,
    spanId: randomBytes(8).toString('hex'),
    startTimeUnixNano: String(start),
    status: error === null ? {} : { code: 2, message: errorLineOf(error) },
    traceId: randomBytes(16).toString('hex'),
  });
});

setInterval(() => {
  if (spans.length === 0) {
    return;
  }

  const body = JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: [attribute('service.name', 'greeter')] },
        scopeSpans: [{ scope: { name: 'bead' }, spans: spans.splice(0) }],
      },
    ],
  });

  fetch(`${collector}/v1/traces`, {
    body,
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  }).catch((lost: unknown) => {
    console.error('spans lost', lost);
  });
}, 1_000);
```

A span comes once its call has ended. It shows no envelope and no subscription's credit, and a call that
crosses two servers gives two traces, since Bead's wire carries no trace context.
