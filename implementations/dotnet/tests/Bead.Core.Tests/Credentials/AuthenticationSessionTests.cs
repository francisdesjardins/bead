using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>
/// The session a connection authenticated, over the in-memory transport: what its end takes with it,
/// how long its function is told that a kept token will not do, and what its gauges count (spec 13.6,
/// 13.13, 13.14).
/// </summary>
public sealed class AuthenticationSessionTests : IAsyncLifetime
{
    private const string Issuer = "https://issuer.example";

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);
    private static readonly Texts Utf8 = new();
    private static readonly Procedure WhoAmI = new() { ServiceId = 1, ServiceRevision = 1, ProcedureId = 2, ProcedureName = "whoami" };
    private static readonly Procedure Feed = new() { ServiceId = 1, ServiceRevision = 1, ProcedureId = 7, ProcedureName = "feed" };
    private static readonly Procedure Authenticate = new() { ServiceId = 0, ServiceRevision = 1, ProcedureId = 1, ProcedureName = "authenticate", MaximumPayloadBytes = 65_535 };

    private readonly ShiftedClock _clock = new();
    private readonly MemoryTransportServer _transport;
    private readonly Server<string> _server;
    private readonly List<string> _heard = [];
    private readonly TaskCompletionSource _released = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource _subscribing = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource _slow = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private TaskCompletionSource? _firstInRound;
    private ConcurrentQueue<string>? _checked;
    private TaskCompletionSource? _settledSlow;
    private bool _waits;
    private int _refusesFirst;

    public AuthenticationSessionTests()
    {
        _transport = new MemoryTransportServer(new MemoryTransportServerOptions { Clock = _clock });
        _server = new Server<string>(_transport, new ServerOptions { Credentials = new Credentials { Audiences = ["api"], VerifyAccessToken = Verified } });
        _server.Services.GetRequestResolver(WhoAmI, new RequestResolverDependencies<string, string> { Serializer = Utf8 })((request, response) =>
        {
            return response.Answer(SubOf(request.Session));
        });
        Notified = _server.Services.GetNotificationResolver(Feed, new NotificationResolverDependencies<string, string, string> { Serializer = Utf8 })(async (_, response) =>
        {
            if (_waits)
            {
                _subscribing.TrySetResult();
                await _released.Task;
            }

            await response.Answer("");
        });
    }

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    private INotificationResolver<string> Notified { get; }

    public async ValueTask InitializeAsync()
    {
        await _transport.Start();
    }

    public async ValueTask DisposeAsync()
    {
        _slow.TrySetResult();
        _released.TrySetResult();
        await _server.DisposeAsync();
        await _transport.DisposeAsync();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Ends_behind_its_answer_what_a_call_subscribed_in_a_session_ended_since_another_opened_or_not(bool isOpenedAnew)
    {
        var client = await Connected((_) =>
        {
            return "ada";
        });

        Assert.Equal("ada", await Ask(client));

        _waits = true;

        var registering = Register(client);

        await _subscribing.Task.WaitAsync(Patience, Cancelled);
        await _server.Router.EndSession(new SessionIdentifier { Issuer = Issuer, Sub = "ada" });

        if (isOpenedAnew)
        {
            Assert.Equal("32", await Ask(client));
            Assert.Equal("ada", await Ask(client));
        }

        _released.SetResult();
        await registering;
        await Heard("ended 32");

        Assert.Empty(await Subscribers());
        Assert.Equal(["ended 32"], Told());
    }

    // spec 13.14.6
    [Fact]
    public async Task Tells_its_function_again_that_a_kept_token_will_not_do_after_an_ask_that_gave_nothing()
    {
        var kept = "refused";
        var isAway = true;
        var client = await Connected((ask) =>
        {
            if (!ask.Refresh)
            {
                return kept;
            }

            if (isAway)
            {
                isAway = false;

                throw new IOException("the network blinked");
            }

            return kept = "ada";
        });

        Assert.Equal("32", await Ask(client));
        Assert.Equal("the network blinked", await Ask(client));
        Assert.Equal("ada", await Ask(client));
    }

    [Fact]
    public async Task Counts_the_timer_of_a_credentials_session_alone_as_timed()
    {
        foreach (var each in new[] { "ada", "bob", "cid" })
        {
            await Ask(await Connected((_) =>
            {
                return each;
            }));
        }

        var counts = (await _server.Gauges()).Router.Counts;

        Assert.Equal((3, 0, 0), (counts["authenticatedSessions"], counts["credentialSessions"], counts["timedCredentialSessions"]));
    }

    [Fact]
    public async Task Ends_what_a_session_past_its_end_held_before_another_opens_its_timer_not_come()
    {
        var client = await Connected((_) =>
        {
            return "ada";
        });

        await Register(client);
        _clock.Shift = TimeSpan.FromSeconds(700);

        Assert.Equal("32", await Ask(client));
        Assert.Equal("ada", await Ask(client));

        Assert.Empty(await Subscribers());
        await Heard("ended 32");
        Assert.Equal(["ended 32"], Told());
    }

    [Fact]
    public async Task Opens_no_session_for_an_authentication_overtaken_whose_connections_session_ended_since()
    {
        var client = await Connected(null);
        var slow = Authenticated(client, "slow");

        await _subscribing.Task.WaitAsync(Patience, Cancelled);
        await Authenticated(client, "ada");
        await _server.Router.EndSession(new SessionIdentifier { Issuer = Issuer, Sub = "ada" });
        _slow.SetResult();

        Assert.Equal(0u, await slow);
        Assert.Equal(0, (await _server.Gauges()).Router.Counts["authenticatedSessions"]);

        await Register(client, new RegistrationOptions { Credential = Credential.None });

        Assert.Equal(["nobody"], await Subscribers());
    }

    [Fact]
    public async Task Tells_its_function_again_that_a_kept_token_will_not_do_after_an_ask_that_outlasted_its_time()
    {
        var clock = new FakeTimeProvider();
        var told = new List<bool>();
        var settle = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        // ! it reads no signal, and settles long after its ten seconds
        var client = new Client<MemoryTransportClient>(new MemoryTransportClient(new MemoryTransportClientOptions { Clock = clock }), new ClientOptions
        {
            AccessToken = async (ask) =>
            {
                told.Add(ask.Refresh);

                if (told.Count != 2)
                {
                    return ask.Refresh ? "ada" : "refused";
                }

                started.SetResult();

                return await settle.Task;
            },
        });

        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = _transport });
        Assert.Equal("32", await Ask(client));

        var under = Ask(client);

        await started.Task.WaitAsync(Patience, Cancelled);
        clock.Advance(TimeSpan.FromSeconds(10));
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return under;
        });
        settle.SetResult("refused");

        Assert.Equal("ada", await Ask(client));
        Assert.Equal([false, true, true], told);
    }

    [Fact]
    public async Task Tells_no_ask_so_within_the_minute_for_one_not_told_so_that_throws()
    {
        var told = new List<bool>();
        var client = await Connected((ask) =>
        {
            told.Add(ask.Refresh);

            return told.Count == 3 ? throw new IOException("blink") : "refused";
        });

        for (var n = 0; n < 5; n++)
        {
            await Ask(client);
        }

        Assert.Equal([false, true, false, false, false], told);
    }

    [Fact]
    public async Task Tells_no_ask_so_within_the_minute_of_one_its_connection_closed_under()
    {
        var second = new List<bool>();
        var settle = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var other = new Client<MemoryTransportClient>(new MemoryTransportClient(), new ClientOptions
        {
            AccessToken = async (ask) =>
            {
                second.Add(ask.Refresh);

                if (second.Count != 2)
                {
                    return "refused";
                }

                started.SetResult();

                return await settle.Task;
            },
        });

        await other.Transport.Connect(new MemoryTransportClientConnectOptions { Server = _transport });
        await Ask(other);

        var under = Ask(other);

        await started.Task.WaitAsync(Patience, Cancelled);
        await other.Transport.Reconnect();
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return under;
        });
        settle.SetResult("refused");
        await Ask(other);
        await Ask(other);

        Assert.Equal([false, true, false, false], second);
    }

    private static string SubOf(CallSession? session)
    {
        if (session?.Data is not JsonElement claims)
        {
            return "nobody";
        }

        return (claims.TryGetProperty("order", out var order) ? order : claims.GetProperty("sub")).GetString() ?? "";
    }

    private async ValueTask<JsonElement?> Verified(AccessTokenVerificationRequest request, CancellationToken cancellationToken)
    {
        var token = request.Token;
        if (token == "slow")
        {
            _subscribing.TrySetResult();
            await _slow.Task;
            _settledSlow?.TrySetResult();
        }

        if (token.StartsWith("fault.", StringComparison.Ordinal))
        {
            throw new IOException("the verifier failed");
        }

        _checked?.Enqueue(token);
        if (Interlocked.Exchange(ref _refusesFirst, 0) == 1)
        {
            return null;
        }

        if (token.StartsWith("round-", StringComparison.Ordinal))
        {
            if (token.EndsWith("-0", StringComparison.Ordinal) && _firstInRound is { } first)
            {
                await first.Task;
            }

            return JsonSerializer.SerializeToElement(new
            {
                aud = "api",
                exp = _clock.GetUtcNow().ToUnixTimeSeconds() + 600,
                iss = Issuer,
                order = token,
                sub = "ada",
            });
        }

        if (token.StartsWith("person-", StringComparison.Ordinal))
        {
            var sub = token["person-".Length..];
            var claims = new Dictionary<string, object>
            {
                ["iss"] = Issuer,
                ["sid"] = "same-person",
                ["exp"] = _clock.GetUtcNow().ToUnixTimeSeconds() + 600,
                ["aud"] = "api",
            };
            if (sub != "without-sub")
            {
                claims.Add("sub", sub);
            }

            return JsonSerializer.SerializeToElement(claims);
        }

        return token.StartsWith("refused", StringComparison.Ordinal)
            ? null
            : JsonSerializer.SerializeToElement(new Dictionary<string, object>
            {
                ["iss"] = Issuer,
                ["sub"] = token == "slow" || token.EndsWith(".private", StringComparison.Ordinal) ? "ada" : token,
                ["exp"] = _clock.GetUtcNow().ToUnixTimeSeconds() + (token switch
                {
                    "long" => 3_600,
                    "brief" => 5,
                    "short" => 240,
                    _ => 600,
                }),
                ["aud"] = "api",
            });
    }

    // whom a notification goes to, by its filter: read in the turn it is told
    private async Task<List<string>> Subscribers()
    {
        var read = new List<string>();

        await Notified.Notify("one", new NotifyOptions
        {
            Filter = (subscriber) =>
            {
                read.Add(SubOf(subscriber.Session));

                return true;
            },
        });

        return read;
    }


    // spec 13.13.3
    [Fact]
    public async Task Keeps_the_last_of_five_authentications_sent_in_one_turn()
    {
        await using var client = await Connected(null);

        for (var round = 0; round < 200; round++)
        {
            var first = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _firstInRound = first;
            var calls = new Task<uint>[5];
            for (var index = 0; index < calls.Length; index++)
            {
                calls[index] = Authenticated(client, $"round-{round}-{index}");
            }

            try
            {
                Assert.True(await calls[^1].WaitAsync(Patience, Cancelled) > 0);
            }
            finally
            {
                first.SetResult();
            }

            Assert.All(await Task.WhenAll(calls).WaitAsync(Patience, Cancelled), (left) =>
            {
                Assert.True(left > 0);
            });
            Assert.Equal($"round-{round}-4", await Ask(client));
        }
    }

    // spec 13.13.2
    [Fact]
    public async Task Keeps_the_first_sub_its_connection_learned_whatever_tokens_come_after()
    {
        await using var client = await Connected(null);

        Assert.True(await Authenticated(client, "person-ada") > 0);
        await Register(client, new RegistrationOptions { Credential = Credential.None });
        Assert.True(await Authenticated(client, "person-without-sub") > 0);
        var refused = await Assert.ThrowsAsync<FailureException>(async () =>
        {
            await Authenticated(client, "person-bob");
        });
        Assert.Equal((ushort)ProtocolCode.AccessDenied, refused.Code);

        await _server.Router.EndSession(new SessionIdentifier { Issuer = Issuer, Sub = "ada" });
        Assert.Empty(await Subscribers());
        await Heard("ended 32");
        Assert.Equal(["ended 32"], Told());
    }

    // spec 13.13.5
    [Fact]
    public async Task Sets_and_deletes_no_session_on_a_connection_that_authenticated()
    {
        await using var client = await Connected(null);
        var handle = ServiceLink.Handle;
        var sessions = _server.Sessions;
        var local = sessions.Set(sessions.Create(handle));

        Assert.Equal(local.SessionToken, sessions.GetOrElseSet(handle).SessionToken);
        Assert.True(sessions.Delete(handle));
        Assert.True(await Authenticated(client, "ada") > 0);

        AssertRefused();
        _clock.Shift = TimeSpan.FromSeconds(700);
        AssertRefused();

        void AssertRefused()
        {
            var refusal = Assert.Throws<InvalidOperationException>(() => { return sessions.Set(sessions.Create(handle)); });
            Assert.Contains("the connection authenticated by an access token keeps the session", refusal.Message, StringComparison.Ordinal);
            Assert.Throws<InvalidOperationException>(() => { return sessions.GetOrElseSet(handle); });
            Assert.Throws<InvalidOperationException>(() => { return sessions.Delete(handle); });
            Assert.Null(sessions.Get(handle));
        }
    }

    // spec 13.14
    [Fact]
    public async Task Carries_its_token_in_no_event_no_trace_and_no_report()
    {
        var tokens = new Queue<string>(["refused.private", "fault.private", "accepted.private"]);
        var observed = new ConcurrentQueue<string>();
        await using var client = await Connected((_) =>
        {
            return tokens.Dequeue();
        });
        client.Router.Debug += (_, envelope) => { observed.Enqueue(envelope.ToString()); };
        client.Router.Error += (error) => { observed.Enqueue(error.ToString()); };
        _server.Router.Debug += (_, envelope) => { observed.Enqueue(envelope.ToString()); };
        _server.Router.Error += (error, _) => { observed.Enqueue(error.ToString()); };
        _server.Router.AccessRefused += (refusal) => { observed.Enqueue(refusal.ToString()); };

        Assert.Equal("32", await Ask(client));
        Assert.Equal(((int)ProtocolCode.ProcedureFailed).ToString(System.Globalization.CultureInfo.InvariantCulture), await Ask(client));
        Assert.Equal("ada", await Ask(client));

        Assert.NotEmpty(observed);
        Assert.All(observed, (entry) =>
        {
            Assert.DoesNotContain(".private", entry, StringComparison.Ordinal);
        });
    }

    // spec 13.14.1
    [Fact]
    public async Task Presents_its_connections_session_for_a_call_that_gives_no_credential_and_what_it_gives_for_any_other()
    {
        var asked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var supplied = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var client = new Client<MemoryTransportClient>(new MemoryTransportClient(), new ClientOptions
        {
            AccessToken = (_) =>
            {
                asked.TrySetResult();

                return new ValueTask<string?>(supplied.Task);
            },
        });
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = _transport });
        var waiting = Ask(client);
        await asked.Task.WaitAsync(Patience, Cancelled);

        Assert.Equal("nobody", await Publicly(client));
        supplied.SetResult("ada");
        Assert.Equal("ada", await waiting);
        Assert.Equal("ada", await Publicly(client));
    }

    // spec 13.14.2
    [Fact]
    public async Task Holds_a_call_until_its_connection_authenticated_within_its_own_timeout_and_its_own_signal_then_sends_it_once()
    {
        var clock = new FakeTimeProvider();
        var asked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var supplied = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var asks = 0;
        await using var client = new Client<MemoryTransportClient>(new MemoryTransportClient(new MemoryTransportClientOptions { Clock = clock }), new ClientOptions
        {
            AccessToken = (_) =>
            {
                Interlocked.Increment(ref asks);
                asked.TrySetResult();

                return new ValueTask<string?>(supplied.Task);
            },
        });
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = _transport });
        var sent = 0;
        client.Router.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Tx && envelope.Header is RequestHeader { ServiceId: 1 })
            {
                Interlocked.Increment(ref sent);
            }
        };
        var waiting = Ask(client);
        using var signal = new CancellationTokenSource();
        var timingOut = client.Router.Request(ReadOnlyMemory<byte>.Empty, new RouterRequest(WhoAmI, new ResolvedRequestOptions { Timeout = TimeSpan.FromMilliseconds(200) }));
        var cancelled = client.Router.Request(ReadOnlyMemory<byte>.Empty, new RouterRequest(WhoAmI, new ResolvedRequestOptions
        {
            Timeout = Patience,
            CancellationToken = signal.Token,
        }));

        await asked.Task.WaitAsync(Patience, Cancelled);
        clock.Advance(TimeSpan.FromMilliseconds(199));
        Assert.False(timingOut.IsCompleted);
        await signal.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
        {
            await cancelled;
        });
        clock.Advance(TimeSpan.FromMilliseconds(1));
        await Assert.ThrowsAsync<TimeoutException>(async () =>
        {
            await timingOut;
        });
        supplied.SetResult("ada");

        Assert.Equal("ada", await waiting);
        Assert.Equal(1, asks);
        clock.Advance(TimeSpan.FromSeconds(14));
        await _server.Gauges();
        Assert.Equal(1, Volatile.Read(ref sent));
    }

    // spec 13.14.2
    [Fact]
    public async Task Fails_a_call_disposed_while_it_waits_for_authentication_without_sending_it()
    {
        var clock = new FakeTimeProvider();
        var asked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var supplied = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var sent = 0;
        await using var client = new Client<MemoryTransportClient>(
            new MemoryTransportClient(new MemoryTransportClientOptions { Clock = clock }),
            new ClientOptions
            {
                AccessToken = (_) =>
                {
                    asked.TrySetResult();

                    return new ValueTask<string?>(supplied.Task);
                },
            });
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = _transport });
        client.Router.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Tx && envelope.Header is RequestHeader { ServiceId: 1 })
            {
                Interlocked.Increment(ref sent);
            }
        };

        var waiting = client.Router.Request(ReadOnlyMemory<byte>.Empty, new RouterRequest(WhoAmI, new ResolvedRequestOptions { Timeout = Patience }));
        try
        {
            await asked.Task.WaitAsync(Patience, Cancelled);
            await client.Router.DisposeAsync().AsTask().WaitAsync(Patience, Cancelled);
            var ended = await Assert.ThrowsAsync<DisconnectException>(() =>
            {
                return waiting.WaitAsync(Patience, Cancelled);
            });
            Assert.Equal("the router was disposed", ended.Message);
        }
        finally
        {
            supplied.TrySetResult("ada");
        }
        clock.Advance(TimeSpan.FromSeconds(14));
        await _server.Gauges();
        Assert.Equal(0, Volatile.Read(ref sent));
    }


    // spec 13.14.1
    [Fact]
    public async Task Subscribes_with_none_in_writing_while_its_function_fails_and_refuses_any_other_credential_on_a_registration()
    {
        var clock = new FakeTimeProvider();
        var asks = 0;
        await using var client = new Client<MemoryTransportClient>(
            new MemoryTransportClient(new MemoryTransportClientOptions { Clock = clock }),
            new ClientOptions
            {
                AccessToken = (_) =>
                {
                    Interlocked.Increment(ref asks);
                    throw new IOException("the issuer is away");
                },
            });
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = _transport });

        var rejected = await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return Register(client, new RegistrationOptions { Credential = Credential.Opaque() });
        });
        Assert.Contains("a registration gives no credential, or none in writing", rejected.Message, StringComparison.Ordinal);

        await Register(client, new RegistrationOptions { Credential = Credential.None }).WaitAsync(Patience, Cancelled);
        Assert.Equal(["nobody"], await Subscribers());
        clock.Advance(TimeSpan.FromSeconds(14));
        Assert.Equal(0, Volatile.Read(ref asks));

        Assert.Equal("the issuer is away", await Ask(client));
        Assert.Equal(1, Volatile.Read(ref asks));
    }

    // spec 13.14.2
    [Theory]
    [InlineData(null, null)]
    [InlineData("refused", ProtocolCode.SessionRequired)]
    [InlineData("fault.private", ProtocolCode.ProcedureFailed)]
    public async Task Fails_the_calls_that_wait_for_an_authentication_that_fails_and_the_next_call_starts_another(string? token, ProtocolCode? refusal)
    {
        var first = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var asks = 0;
        await using var client = new Client<MemoryTransportClient>(new MemoryTransportClient(), new ClientOptions
        {
            AccessToken = (_) =>
            {
                if (Interlocked.Increment(ref asks) == 1)
                {
                    entered.SetResult();
                    return new ValueTask<string?>(first.Task);
                }

                return ValueTask.FromResult<string?>("ada");
            },
        });
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = _transport });

        var waiting = Task.WhenAll(Ask(client), Ask(client), Ask(client));
        await entered.Task.WaitAsync(Patience, Cancelled);
        var expected = refusal is { } code
            ? ((int)code).ToString(System.Globalization.CultureInfo.InvariantCulture)
            : "the issuer is away";
        if (token is null)
        {
            first.SetException(new IOException(expected));
        }
        else
        {
            first.SetResult(token);
        }

        Assert.Equal([expected, expected, expected], await waiting.WaitAsync(Patience, Cancelled));
        Assert.Equal(1, Volatile.Read(ref asks));
        Assert.True(client.Transport.IsOpen);

        Assert.Equal("ada", await Ask(client));
        Assert.Equal(2, Volatile.Read(ref asks));
    }

    // spec 13.14.2
    [Fact]
    public async Task Fails_every_call_that_would_wait_once_its_server_said_it_takes_no_access_token_and_asks_no_more()
    {
        var clock = new FakeTimeProvider();
        await using var transport = new MemoryTransportServer(new MemoryTransportServerOptions { Clock = clock });
        await using var server = new Server<string>(transport);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var first = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var asks = 0;
        var reports = 0;
        await using var client = new Client<MemoryTransportClient>(
            new MemoryTransportClient(new MemoryTransportClientOptions { Clock = clock }),
            new ClientOptions
            {
                AccessToken = (_) =>
                {
                    if (Interlocked.Increment(ref asks) == 1)
                    {
                        entered.SetResult();
                        return new ValueTask<string?>(first.Task);
                    }

                    return ValueTask.FromResult<string?>("ada");
                },
            });
        client.Router.Error += (_) => { Interlocked.Increment(ref reports); };
        server.Services.GetRequestResolver(WhoAmI, new RequestResolverDependencies<string, string> { Serializer = Utf8 })((_, response) =>
        {
            return response.Answer("public");
        });
        await transport.Start();
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = transport });
        var request = client.Services.GetRequest(WhoAmI, new RequestDependencies<string, string> { Serializer = Utf8 });

        var waiting = Task.WhenAll(Enumerable.Range(0, 5).Select((_) => { return Refused(request("", null)); }));
        await entered.Task.WaitAsync(Patience, Cancelled);
        first.SetResult("ada");
        await waiting.WaitAsync(Patience, Cancelled);
        clock.Advance(TimeSpan.FromSeconds(64));

        await Refused(request("", null));
        Assert.Equal("public", await request("", new RequestOptions { Credential = Credential.None }));
        Assert.Equal(1, Volatile.Read(ref asks));
        Assert.Equal(1, Volatile.Read(ref reports));

        await client.Transport.Reconnect();
        await Refused(request("", null));
        Assert.Equal(2, Volatile.Read(ref asks));

        static async Task Refused(Task<string> call)
        {
            var error = await Assert.ThrowsAsync<FailureException>(() => { return call; });
            Assert.Equal((ushort)ProtocolCode.ServiceUnknown, error.Code);
            Assert.Equal("its server takes no access token", error.Detail);
        }
    }

    // spec 13.14.3
    [Fact]
    public async Task Asks_its_function_at_the_first_call_alone_at_no_connect_no_reconnection_and_on_no_connection_that_is_not_open()
    {
        var clock = new FakeTimeProvider();
        var asks = 0;
        await using var client = await Connected((_) =>
        {
            Interlocked.Increment(ref asks);

            return "ada";
        }, clock);

        clock.Advance(TimeSpan.FromSeconds(64));
        await client.Transport.Reconnect();
        clock.Advance(TimeSpan.FromSeconds(64));
        Assert.Equal(0, asks);
        Assert.Equal("ada", await Ask(client));
        await client.Transport.CloseConnection();
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return Ask(client);
        });
        clock.Advance(TimeSpan.FromSeconds(64));
        Assert.Equal(1, asks);
    }

    // spec 13.14.4
    [Fact]
    public async Task Sends_no_call_again_that_its_server_refused_as_its_session_ended_and_authenticates_before_the_next()
    {
        var clock = new FakeTimeProvider();
        _clock.Source = clock;
        var asks = 0;
        var sent = 0;
        await using var client = await Connected((_) =>
        {
            Interlocked.Increment(ref asks);

            return "ada";
        }, clock);
        client.Router.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Tx && envelope.Header is RequestHeader { ServiceId: 1 })
            {
                Interlocked.Increment(ref sent);
            }
        };

        Assert.Equal("ada", await Ask(client));
        _clock.Shift += TimeSpan.FromSeconds(700);
        Assert.Equal("32", await Ask(client));
        clock.Advance(TimeSpan.FromSeconds(74));
        await _server.Gauges();
        Assert.Equal(2, Volatile.Read(ref sent));
        Assert.Equal(1, Volatile.Read(ref asks));
        Assert.Equal("ada", await Ask(client));
        Assert.Equal(3, Volatile.Read(ref sent));
        Assert.Equal(2, Volatile.Read(ref asks));
    }

    // spec 13.14.5
    [Theory]
    [InlineData("long", 3_300_000)]
    [InlineData("short", 120_000)]
    public async Task Asks_again_five_minutes_before_the_end_or_halfway_to_it_where_that_is_later(string token, int renew)
    {
        var clock = new FakeTimeProvider();
        _clock.At = clock.GetUtcNow();
        var renewed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var asked = new ConcurrentQueue<bool>();
        await using var client = await Connected((request) =>
        {
            asked.Enqueue(request.Refresh);

            if (request.Refresh)
            {
                renewed.TrySetResult();
            }

            return token;
        }, clock);

        Assert.Equal(token, await Ask(client));
        clock.Advance(TimeSpan.FromMilliseconds(renew - 1));
        Assert.Equal([false], asked.ToArray());
        clock.Advance(TimeSpan.FromMilliseconds(1));
        await renewed.Task.WaitAsync(Patience, Cancelled);
        Assert.Equal([false, true], asked.ToArray());
    }

    // spec 13.14.6
    [Fact]
    public async Task Tells_its_function_whether_a_token_it_kept_will_do_and_sends_again_one_its_server_refused()
    {
        var clock = new FakeTimeProvider();
        _clock.At = clock.GetUtcNow();
        _refusesFirst = 1;
        _checked = new ConcurrentQueue<string>();
        var told = new ConcurrentQueue<bool>();
        var renewed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var client = await Connected((request) =>
        {
            told.Enqueue(request.Refresh);
            if (told.Count == 3)
            {
                renewed.TrySetResult();
            }

            return "short";
        }, clock);

        Assert.Equal("32", await Ask(client));
        Assert.Equal("short", await Ask(client));
        Assert.Equal(["short", "short"], _checked.ToArray());
        Assert.Equal([false, true], told.ToArray());

        clock.Advance(TimeSpan.FromMinutes(2));
        await renewed.Task.WaitAsync(Patience, Cancelled);
        Assert.Equal([false, true, true], told.ToArray());
    }

    // spec 13.14.6
    [Fact]
    public async Task Tells_its_function_for_a_call_that_a_kept_token_will_not_do_once_a_minute_at_most()
    {
        var clock = new FakeTimeProvider();
        _clock.At = clock.GetUtcNow();
        var told = new ConcurrentQueue<bool>();
        _checked = new ConcurrentQueue<string>();
        var token = "refused";
        await using var client = await Connected((request) =>
        {
            told.Enqueue(request.Refresh);

            return token;
        }, clock);

        Assert.Equal("32", await Ask(client));
        Assert.Equal("32", await Ask(client));
        clock.Advance(TimeSpan.FromMilliseconds(500));
        Assert.Equal("32", await Ask(client));
        clock.Advance(TimeSpan.FromMilliseconds(59_499));
        Assert.Equal("32", await Ask(client));
        Assert.Equal([false, true, false, false], told.ToArray());
        clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal("32", await Ask(client));
        Assert.Equal([false, true, false, false, true], told.ToArray());

        token = "ada";
        Assert.Equal("ada", await Ask(client));
        _clock.Shift += TimeSpan.FromSeconds(700);
        token = "refused";
        Assert.Equal("32", await Ask(client));
        Assert.Equal(6, told.Count);
        Assert.Equal("32", await Ask(client));
        await client.Transport.Reconnect();
        Assert.Equal("32", await Ask(client));

        Assert.Equal([false, true, false, false, true, false, true, false], told.ToArray());
        Assert.Equal(["refused", "refused", "refused", "refused", "refused", "ada", "refused", "refused"], _checked.ToArray());
    }

    // debugging 7.2
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Counts_an_authentication_under_its_own_procedure_at_both_ends_debugging_7_2(bool withoutVerifier)
    {
        var clock = new FakeTimeProvider();
        _clock.At = clock.GetUtcNow();
        var clientMetrics = new MetricsRegistry();
        var serverMetrics = new MetricsRegistry();
        await using var transport = new MemoryTransportServer(new MemoryTransportServerOptions { Clock = clock });
        await using var server = new Server<string>(transport, new ServerOptions
        {
            Credentials = withoutVerifier ? null : new Credentials { Audiences = ["api"], VerifyAccessToken = Verified },
            MetricsRegistry = serverMetrics,
        });
        await using var client = new Client<MemoryTransportClient>(
            new MemoryTransportClient(new MemoryTransportClientOptions { Clock = clock }),
            new ClientOptions
            {
                AccessToken = (_) => { return ValueTask.FromResult<string?>("ada"); },
                MetricsRegistry = clientMetrics,
            });
        server.Services.GetRequestResolver(WhoAmI, new RequestResolverDependencies<string, string> { Serializer = Utf8 })((request, response) =>
        {
            return response.Answer(SubOf(request.Session));
        });
        await transport.Start();
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = transport });

        const string startedAtClient = "bead_client_call_started_total{rpc_method=\"0/authenticate\"}";
        const string startedAtServer = "bead_server_call_started_total{rpc_method=\"0/authenticate\"}";
        const string otherAtServer = "bead_server_call_started_total{rpc_method=\"_OTHER\"}";
        var serverSeries = withoutVerifier ? otherAtServer : startedAtServer;
        Assert.Contains(startedAtClient + " 0\n", clientMetrics.Exposition().Text, StringComparison.Ordinal);
        Assert.Contains(serverSeries + " 0\n", serverMetrics.Exposition().Text, StringComparison.Ordinal);
        Assert.Equal(withoutVerifier ? "18" : "ada", await Ask(client));
        Assert.Contains(startedAtClient + " 1", MetricsTests.CountsOf(clientMetrics));
        Assert.Contains(serverSeries + " 1", MetricsTests.CountsOf(serverMetrics));
        if (withoutVerifier)
        {
            Assert.DoesNotContain(startedAtServer, serverMetrics.Exposition().Text, StringComparison.Ordinal);
        }
    }

    // spec 13.14.2
    [Fact]
    public async Task Counts_a_call_and_its_duration_from_the_turn_it_is_made_its_wait_in_it()
    {
        var clock = new FakeTimeProvider();
        var registry = new MetricsRegistry();
        var supplied = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var asked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var client = await Connected(clock, new ClientOptions
        {
            AccessToken = (_) =>
            {
                asked.TrySetResult();

                return new ValueTask<string?>(supplied.Task);
            },
            MetricsRegistry = registry,
        });
        var request = client.Services.GetRequest(WhoAmI, new RequestDependencies<string, string> { Serializer = Utf8 });

        var waiting = request("", null);
        await asked.Task.WaitAsync(Patience, Cancelled);
        Assert.False(waiting.IsCompleted);
        Assert.Contains("bead_client_call_started_total{rpc_method=\"1/whoami\"} 1", MetricsTests.CountsOf(registry));
        clock.Advance(TimeSpan.FromMilliseconds(300));
        supplied.SetResult("ada");
        Assert.Equal("ada", await waiting.WaitAsync(Patience, Cancelled));
        Assert.Contains("rpc_client_call_duration_seconds_sum{rpc_system_name=\"bead\",rpc_method=\"1/whoami\",rpc_status_code=\"OK\"} 0.3", MetricsTests.CountsOf(registry));

        await client.Transport.Reconnect();
        supplied = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        asked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var expired = request("", new RequestOptions { Timeout = TimeSpan.FromMilliseconds(200) });
        await asked.Task.WaitAsync(Patience, Cancelled);
        clock.Advance(TimeSpan.FromMilliseconds(200));
        Assert.Same(expired, await Task.WhenAny(expired, Task.Delay(Patience, Cancelled)));
        await Assert.ThrowsAsync<TimeoutException>(() => { return expired; });
        Assert.Contains("bead_client_call_handled_total{rpc_method=\"1/whoami\",error_type=\"timeout\",rpc_status_code=\"timeout\"} 1", MetricsTests.CountsOf(registry));
        supplied.TrySetResult("ada");
    }

    // spec 13.14.2
    [Theory]
    [InlineData(0)]
    [InlineData(1)]
    [InlineData(2)]
    public async Task Counts_the_calls_that_wait_against_those_made_after_them_and_never_against_the_authentication(int publicCalls)
    {
        var limit = publicCalls == 0 ? 4 : 2;
        var clock = new FakeTimeProvider();
        var supplied = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var asked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var asks = 0;
        var reached = 0;
        var releasedByServer = new Procedure { ServiceId = 1, ServiceRevision = 1, ProcedureId = 3, ProcedureName = "public" };
        _server.Services.GetRequestResolver(releasedByServer, new RequestResolverDependencies<string, string> { Serializer = Utf8 })(async (_, response) =>
        {
            if (Interlocked.Increment(ref reached) == publicCalls)
            {
                held.TrySetResult();
            }

            await released.Task;
            await response.Answer("public");
        });
        await using var client = await Connected(clock, new ClientOptions
        {
            AccessToken = (_) =>
            {
                Interlocked.Increment(ref asks);
                asked.TrySetResult();

                return new ValueTask<string?>(supplied.Task);
            },
            Limits = RouterLimits.Default with { MaximumAnsweringCalls = limit },
        });
        var publicly = client.Services.GetRequest(releasedByServer, new RequestDependencies<string, string> { Serializer = Utf8 });
        var publicAnswers = Task.WhenAll(Enumerable.Range(0, publicCalls).Select((_) =>
        {
            return publicly("", new RequestOptions { Credential = Credential.None });
        }));
        var request = client.Services.GetRequest(WhoAmI, new RequestDependencies<string, string> { Serializer = Utf8 });
        var room = limit - publicCalls;

        try
        {
            if (publicCalls > 0)
            {
                await held.Task.WaitAsync(Patience, Cancelled);
            }

            var answers = Task.WhenAll(Enumerable.Range(0, room).Select((_) => { return request("", null); }));
            var excess = Enumerable.Range(0, publicCalls == 0 ? 3 : 1).Select((_) => { return request("", null); }).ToArray();

            foreach (var call in excess)
            {
                var refused = await Assert.ThrowsAsync<FailureException>(() => { return call.WaitAsync(Patience, Cancelled); });
                Assert.Equal((ushort)ProtocolCode.CapacityExceeded, refused.Code);
            }

            if (room > 0)
            {
                await asked.Task.WaitAsync(Patience, Cancelled);
                supplied.SetResult("ada");
            }

            Assert.Equal(Enumerable.Repeat("ada", room), await answers.WaitAsync(Patience, Cancelled));
            released.SetResult();
            Assert.Equal(Enumerable.Repeat("public", publicCalls), await publicAnswers.WaitAsync(Patience, Cancelled));
            clock.Advance(TimeSpan.FromSeconds(14));
            Assert.Equal(room == 0 ? 0 : 1, asks);
        }
        finally
        {
            supplied.TrySetResult("ada");
            released.TrySetResult();
        }
    }

    // spec 13.14.6
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Ends_its_functions_signal_past_ten_seconds_and_as_its_connection_closes_and_lets_it_run_to_its_end(bool closes)
    {
        var clock = new FakeTimeProvider();
        var started = new TaskCompletionSource<CancellationToken>(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finished = new ConcurrentQueue<bool>();
        _checked = new ConcurrentQueue<string>();
        var asks = 0;
        var firstSettled = false;
        await using var client = await Connected(clock, new ClientOptions
        {
            AccessToken = async (request) =>
            {
                if (Interlocked.Increment(ref asks) == 1)
                {
                    started.SetResult(request.CancellationToken);
                    await release.Task;
                    Volatile.Write(ref firstSettled, true);

                    return "refused-late";
                }

                finished.Enqueue(Volatile.Read(ref firstSettled));

                return "ada";
            },
        });
        var ask = client.Services.GetRequest(WhoAmI, new RequestDependencies<string, string> { Serializer = Utf8 });
        var options = new RequestOptions { Timeout = TimeSpan.FromSeconds(20) };
        var first = ask("", options);

        try
        {
            var signal = await started.Task.WaitAsync(Patience, Cancelled);
            Assert.False(signal.IsCancellationRequested);
            if (closes)
            {
                await client.Transport.Reconnect();
                await Assert.ThrowsAsync<DisconnectException>(() => { return first.WaitAsync(Patience, Cancelled); });
            }
            else
            {
                clock.Advance(TimeSpan.FromMilliseconds(9_999));
                Assert.False(signal.IsCancellationRequested);
                Assert.False(first.IsCompleted);
                clock.Advance(TimeSpan.FromMilliseconds(1));
                Assert.Same(first, await Task.WhenAny(first, Task.Delay(Patience, Cancelled)));
                await Assert.ThrowsAsync<TimeoutException>(() => { return first; });
            }

            Assert.True(signal.IsCancellationRequested);
            Assert.False(Volatile.Read(ref firstSettled));

            var next = ask("", options);
            clock.Advance(TimeSpan.FromSeconds(5));
            Assert.Equal(1, Volatile.Read(ref asks));
            Assert.Empty(_checked);
            release.SetResult();

            Assert.Equal("ada", await next.WaitAsync(Patience, Cancelled));
            Assert.Equal([true], finished.ToArray());
            Assert.Equal(["ada"], _checked.ToArray());
        }
        finally
        {
            release.TrySetResult();
        }
    }

    [Fact]
    public async Task Drops_what_its_verifier_settles_to_once_its_connection_closed()
    {
        var clock = new FakeTimeProvider();
        _clock.Source = clock;
        _settledSlow = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sent = new ConcurrentQueue<TracedEnvelope>();
        _server.Router.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Tx)
            {
                sent.Enqueue(envelope);
            }
        };
        await using var client = await Connected(clock, new ClientOptions());

        var attempt = Authenticated(client, "slow");
        try
        {
            await _subscribing.Task.WaitAsync(Patience, Cancelled);
            await client.Transport.CloseConnection();
            await Assert.ThrowsAsync<DisconnectException>(() => { return attempt.WaitAsync(Patience, Cancelled); });
            var before = sent.Count;
            clock.Advance(TimeSpan.FromSeconds(1));
            _slow.SetResult();
            await _settledSlow.Task.WaitAsync(Patience, Cancelled);
            clock.Advance(TimeSpan.FromSeconds(4));
            Assert.Equal(0, (await _server.Gauges()).Router.Counts["authenticatedSessions"]);
            Assert.Equal(before, sent.Count);
        }
        finally
        {
            _slow.TrySetResult();
        }
    }

    // spec 13.14.5
    [Fact]
    public async Task Asks_again_after_an_ask_that_failed_or_gave_the_token_in_force_and_times_none_past_the_end()
    {
        var clock = new FakeTimeProvider();
        _clock.Source = clock;
        using var finished = new SemaphoreSlim(0);
        var timing = new WatchingRenewals(clock, finished);
        var told = new ConcurrentQueue<bool>();
        _checked = new ConcurrentQueue<string>();
        var asks = 0;
        await using var client = await Connected(timing, new ClientOptions
        {
            AccessToken = (request) =>
            {
                told.Enqueue(request.Refresh);
                if (Interlocked.Increment(ref asks) == 2)
                {
                    throw new IOException("the issuer did not answer");
                }

                return ValueTask.FromResult<string?>("brief");
            },
        });
        timing.Watches = true;
        var ask = client.Services.GetRequest(WhoAmI, new RequestDependencies<string, string> { Serializer = Utf8 });

        Assert.Equal("brief", await ask("", new RequestOptions { Timeout = TimeSpan.FromSeconds(20) }));
        Assert.True(await finished.WaitAsync(Patience, Cancelled));
        clock.Advance(TimeSpan.FromMilliseconds(2_499));
        Assert.Equal([false], told.ToArray());
        clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.True(await finished.WaitAsync(Patience, Cancelled));
        Assert.Equal([false, true], told.ToArray());
        clock.Advance(TimeSpan.FromMilliseconds(1_249));
        Assert.Equal([false, true], told.ToArray());
        clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.True(await finished.WaitAsync(Patience, Cancelled));
        Assert.Equal([false, true, true], told.ToArray());
        clock.Advance(TimeSpan.FromMilliseconds(999));
        Assert.Equal([false, true, true], told.ToArray());
        clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.True(await finished.WaitAsync(Patience, Cancelled));
        Assert.Equal([false, true, true, true], told.ToArray());
        Assert.Equal(["brief"], _checked.ToArray());
        Assert.Equal(
            [TimeSpan.FromMilliseconds(2_500), TimeSpan.FromMilliseconds(1_250), TimeSpan.FromSeconds(1)],
            timing.Renewals.ToArray());

        clock.Advance(TimeSpan.FromMilliseconds(74_250));
        Assert.Equal([false, true, true, true], told.ToArray());
        Assert.Equal(["brief"], _checked.ToArray());
        Assert.True(client.Transport.IsOpen);
    }

    // spec 13.14.5
    [Fact]
    public Task Reports_a_timer_its_clock_refuses_and_authenticates_at_the_first_call_past_the_end()
    {
        return CallAfterRefusedRenewal(0);
    }

    // spec 13.14.4
    [Fact]
    public Task Counts_its_sessions_end_from_the_moment_its_request_left()
    {
        return CallAfterRefusedRenewal(300);
    }

    private async Task CallAfterRefusedRenewal(int answerDelay)
    {
        const string reason = "the clock refuses this renewal";
        var clock = new FakeTimeProvider();
        _clock.Source = clock;
        var timing = new ShiftedClock { Source = clock, RefusedDelay = TimeSpan.FromMilliseconds((600_000 - answerDelay) / 2) };
        var reports = new ConcurrentQueue<string>();
        _checked = new ConcurrentQueue<string>();
        var asks = 0;
        var firstToken = answerDelay > 0 ? "slow" : "ada";
        await using var client = await Connected((_) =>
        {
            return Interlocked.Increment(ref asks) == 1 ? firstToken : "ada";
        }, timing);
        client.Router.Error += (error) => { reports.Enqueue(error.Message); };

        var first = Ask(client);
        if (answerDelay > 0)
        {
            await _subscribing.Task.WaitAsync(Patience, Cancelled);
            clock.Advance(TimeSpan.FromMilliseconds(answerDelay));
            _slow.SetResult();
        }

        Assert.Equal("ada", await first.WaitAsync(Patience, Cancelled));
        Assert.Equal([reason], reports.ToArray());
        clock.Advance(TimeSpan.FromMilliseconds(599_999 - (answerDelay * 2)));
        Assert.Equal("ada", await Ask(client));
        Assert.Equal(1, asks);
        Assert.Equal([firstToken], _checked.ToArray());
        clock.Advance(TimeSpan.FromMilliseconds(2));
        if (answerDelay > 0)
        {
            Assert.Equal(1, (await _server.Gauges()).Router.Counts["authenticatedSessions"]);
        }
        Assert.Equal("ada", await Ask(client));
        Assert.Equal(2, asks);
        Assert.Equal([firstToken, "ada"], _checked.ToArray());
        Assert.True(client.Transport.IsOpen);
    }

    // debugging 9.6
    [Theory]
    [InlineData("throws", "error")]
    [InlineData("refused", "SESSION_REQUIRED")]
    [InlineData("fault.ignored", "PROCEDURE_FAILED")]
    [InlineData("waits", "timeout")]
    public async Task Counts_a_call_that_waited_by_how_its_wait_ended_debugging_9_6(string token, string status)
    {
        var clock = new FakeTimeProvider();
        var registry = new MetricsRegistry();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var client = await Connected(clock, new ClientOptions
        {
            MetricsRegistry = registry,
            AccessToken = (_) =>
            {
                if (token == "throws")
                {
                    throw new IOException("the issuer did not answer");
                }

                started.TrySetResult();

                return token == "waits" ? new ValueTask<string?>(release.Task) : ValueTask.FromResult<string?>(token);
            },
        });
        var request = client.Services.GetRequest(WhoAmI, new RequestDependencies<string, string> { Serializer = Utf8 });
        var call = request("", new RequestOptions { Timeout = TimeSpan.FromSeconds(20) });

        try
        {
            if (token == "waits")
            {
                await started.Task.WaitAsync(Patience, Cancelled);
                clock.Advance(TimeSpan.FromSeconds(10));
            }

            Assert.Same(call, await Task.WhenAny(call, Task.Delay(Patience, Cancelled)));
            await Assert.ThrowsAnyAsync<Exception>(() => { return call; });
            var labels = $"rpc_method=\"1/whoami\",error_type=\"{status}\",rpc_status_code=\"{status}\"";
            var samples = MetricsTests.CountsOf(registry);
            Assert.Contains($"bead_client_call_handled_total{{{labels}}} 1", samples);
            Assert.Contains($"rpc_client_call_duration_seconds_count{{rpc_system_name=\"bead\",{labels}}} 1", samples);
            Assert.True(client.Transport.IsOpen);
        }
        finally
        {
            release.TrySetResult("ada");
        }
    }

    // spec 13.14.6
    [Fact]
    public async Task Asks_one_at_a_time_outside_its_applications_call()
    {
        var clock = new FakeTimeProvider();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var seen = new ConcurrentQueue<bool>();
        var callingThread = 0;
        var calls = 0;
        var firstSettled = false;
        await using var client = await Connected(clock, new ClientOptions
        {
            AccessToken = async (_) =>
            {
                seen.Enqueue(Environment.CurrentManagedThreadId == Volatile.Read(ref callingThread));
                if (Interlocked.Increment(ref calls) == 1)
                {
                    started.SetResult();
                    await released.Task;
                    Volatile.Write(ref firstSettled, true);
                }
                else
                {
                    Assert.True(Volatile.Read(ref firstSettled));
                }

                return "ada";
            },
        });
        var request = client.Services.GetRequest(WhoAmI, new RequestDependencies<string, string> { Serializer = Utf8 });

        Volatile.Write(ref callingThread, Environment.CurrentManagedThreadId);
        var first = request("", null);
        Volatile.Write(ref callingThread, 0);
        try
        {
            await started.Task.WaitAsync(Patience, Cancelled);
            Assert.Equal([false], seen.ToArray());
            await client.Transport.Reconnect();
            await Assert.ThrowsAsync<DisconnectException>(() => { return first.WaitAsync(Patience, Cancelled); });
            var next = request("", null);
            Assert.Equal([false], seen.ToArray());
            released.SetResult();
            Assert.Equal("ada", await next.WaitAsync(Patience, Cancelled));
            Assert.Equal([false, false], seen.ToArray());
        }
        finally
        {
            released.TrySetResult();
        }
    }

    // spec 13.14.7
    [Fact]
    public async Task Leaves_its_connection_anonymous_when_its_function_gives_none_and_asks_again_on_the_next_connection()
    {
        var clock = new FakeTimeProvider();
        var asks = 0;
        await using var client = await Connected((_) =>
        {
            Interlocked.Increment(ref asks);

            return null;
        }, clock);

        Assert.Equal("nobody", await Ask(client));
        clock.Advance(TimeSpan.FromSeconds(64));
        Assert.Equal("nobody", await Ask(client));
        Assert.Equal(1, asks);
        await client.Transport.Reconnect();
        Assert.Equal("nobody", await Ask(client));
        Assert.Equal(2, asks);
    }

    // spec 13.14.8
    [Theory]
    [InlineData("grace")]
    [InlineData(null)]
    public async Task Lets_its_connection_go_as_lost_for_anothers_token_and_for_a_function_that_gives_none_any_more(string? replacement)
    {
        var clock = new FakeTimeProvider();
        string? given = "ada";
        await using var client = await Connected((_) =>
        {
            return given;
        }, clock);
        var closed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var closes = new ConcurrentQueue<bool>();
        var sent = 0;
        client.Transport.Close += (clean, _) =>
        {
            closes.Enqueue(clean);
            closed.TrySetResult();
        };
        client.Router.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Tx && envelope.Header is RequestHeader { ServiceId: 1 })
            {
                Interlocked.Increment(ref sent);
            }
        };

        Assert.Equal("ada", await Ask(client));
        given = replacement;
        await _server.Router.EndSession(new SessionIdentifier { Issuer = Issuer, Sub = "ada" });
        Assert.Equal("32", await Ask(client));
        try
        {
            await Ask(client);
        }
        catch (DisconnectException)
        {
            // the next call can lose the connection instead of receiving the authentication failure
        }

        await closed.Task.WaitAsync(Patience, Cancelled);
        clock.Advance(TimeSpan.FromSeconds(4));
        await _server.Gauges();
        Assert.Equal([false], closes.ToArray());
        Assert.Equal(2, Volatile.Read(ref sent));
        await client.Transport.Reconnect();
        Assert.Equal(replacement ?? "nobody", await Ask(client));
    }

    private static async Task<string> Publicly(Client<MemoryTransportClient> client)
    {
        var result = await client.Router.Request(ReadOnlyMemory<byte>.Empty, new RouterRequest(WhoAmI, new ResolvedRequestOptions
        {
            Credential = Credential.None,
            Timeout = Patience,
        }));

        return Utf8.Decode(result.Payload);
    }

    private async Task<Client<MemoryTransportClient>> Connected(Func<AccessTokenAsk, string?>? given, TimeProvider? clock = null)
    {
        var client = new Client<MemoryTransportClient>(new MemoryTransportClient(new MemoryTransportClientOptions { Clock = clock ?? TimeProvider.System }), new ClientOptions
        {
            AccessToken = given is null ? null : (ask) =>
            {
                return ValueTask.FromResult<string?>(given(ask));
            },
        });

        client.Services.Dropped += (_, failure) =>
        {
            lock (_heard)
            {
                _heard.Add($"ended {failure?.Code}");
            }
        };
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = _transport });

        return client;
    }

    private async Task<Client<MemoryTransportClient>> Connected(TimeProvider clock, ClientOptions options)
    {
        var client = new Client<MemoryTransportClient>(new MemoryTransportClient(new MemoryTransportClientOptions { Clock = clock }), options);
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = _transport });

        return client;
    }

    private static async Task<uint> Authenticated(Client<MemoryTransportClient> client, string token)
    {
        var answered = await client.Router.Request(
            Encoding.UTF8.GetBytes($"Bearer {token}"),
            new RouterRequest(Authenticate, new ResolvedRequestOptions { Credential = Credential.None, Timeout = Patience }));

        return System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(answered.Payload.Span);
    }

    private static async Task<string> Ask(Client<MemoryTransportClient> client)
    {
        try
        {
            return await client.Services.GetRequest(WhoAmI, new RequestDependencies<string, string> { Serializer = Utf8 })("", null);
        }
        catch (FailureException refused)
        {
            return $"{(int)refused.Code}";
        }
        catch (IOException away)
        {
            return away.Message;
        }
    }

    private async Task Register(Client<MemoryTransportClient> client, RegistrationOptions? options = null)
    {
        try
        {
            await client.Services.GetNotification(Feed, new NotificationDependencies<string, string, string> { Serializer = Utf8 }).Register(
                "",
                (value) =>
                {
                    lock (_heard)
                    {
                        _heard.Add(value);
                    }

                    return Task.CompletedTask;
                },
                options);
        }
        catch (DisconnectException)
        {
            // dropped as it was answered: its end is told by Dropped
        }
    }

    private List<string> Told()
    {
        lock (_heard)
        {
            return [.. _heard];
        }
    }

    private async Task Heard(string what)
    {
        for (var waited = 0; !Told().Contains(what) && waited < 200; waited++)
        {
            await Task.Delay(5, Cancelled);
        }
    }

    private sealed class WatchingRenewals(FakeTimeProvider clock, SemaphoreSlim finished) : TimeProvider
    {
        public bool Watches { get; set; }

        public ConcurrentQueue<TimeSpan> Renewals { get; } = new();

        public override long TimestampFrequency
        {
            get
            {
                return clock.TimestampFrequency;
            }
        }

        public override DateTimeOffset GetUtcNow()
        {
            return clock.GetUtcNow();
        }

        public override long GetTimestamp()
        {
            return clock.GetTimestamp();
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            var timer = clock.CreateTimer(callback, state, dueTime, period);
            if (Watches && dueTime == TimeSpan.FromSeconds(10))
            {
                return new WatchingAsk(timer, finished);
            }

            if (Watches && dueTime >= TimeSpan.FromSeconds(1) && dueTime <= TimeSpan.FromSeconds(3))
            {
                Renewals.Enqueue(dueTime);
            }

            return timer;
        }
    }

    private sealed class WatchingAsk(ITimer timer, SemaphoreSlim finished) : ITimer
    {
        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            return timer.Change(dueTime, period);
        }

        public void Dispose()
        {
            timer.Dispose();
            finished.Release();
        }

        public ValueTask DisposeAsync()
        {
            Dispose();

            return ValueTask.CompletedTask;
        }
    }

    private sealed class ShiftedClock : TimeProvider
    {
        public TimeSpan Shift { get; set; }

        public DateTimeOffset? At { get; set; }

        public TimeProvider Source { get; set; } = System;

        public TimeSpan? RefusedDelay { get; init; }

        public override DateTimeOffset GetUtcNow()
        {
            return (At ?? Source.GetUtcNow()) + Shift;
        }

        public override long GetTimestamp()
        {
            return Source.GetTimestamp();
        }

        public override long TimestampFrequency
        {
            get
            {
                return Source.TimestampFrequency;
            }
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            if (dueTime == RefusedDelay)
            {
                throw new InvalidOperationException("the clock refuses this renewal");
            }

            return Source.CreateTimer(callback, state, dueTime, period);
        }
    }

    private sealed class Texts : INotificationSerializerClient<string, string, string>, INotificationSerializerServer<string, string, string>
    {
        public string DecodeNotification(ReadOnlyMemory<byte> bytes)
        {
            return Encoding.UTF8.GetString(bytes.Span);
        }

        public ReadOnlyMemory<byte> EncodeNotification(string value)
        {
            return Encoding.UTF8.GetBytes(value);
        }

        public ReadOnlyMemory<byte> Encode(string value)
        {
            return Encoding.UTF8.GetBytes(value);
        }

        public string Decode(ReadOnlyMemory<byte> bytes)
        {
            return Encoding.UTF8.GetString(bytes.Span);
        }
    }
}
