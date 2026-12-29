using Bead.Interop;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>
/// <see cref="RouterClient"/> given a registry: one registry summing the two ends of real calls, its
/// counts exact under calls made at once from many threads, and what the side that hears counts.
/// </summary>
public sealed partial class RouterClientTests
{
    // helpers

    // A metric sample for the requester's echo procedure.
    private static string MadeOf((string Family, string Value) sample, string? status = null)
    {
        const string Method = "rpc_method=\"2/echo\"";
        var (family, value) = sample;
        var duration = family.StartsWith("duration", StringComparison.Ordinal);
        var prefix = duration ? "rpc" : "bead";
        var labels = duration ? $"rpc_system_name=\"bead\",{Method}" : Method;

        if (status is not null)
        {
            if (status != "OK")
            {
                labels += $",error_type=\"{status}\"";
            }

            labels += $",rpc_status_code=\"{status}\"";
        }

        return $"{prefix}_client_call_{family}{{{labels}}} {value}";
    }

    // the handled and started counts a registry holds, and the _count of each duration
    private static List<string> CallCountsOf(MetricsRegistry registry)
    {
        return [.. MetricsTests.CountsOf(registry).Where((line) =>
        {
            return !line.Contains("_sum{", StringComparison.Ordinal);
        }).Order(StringComparer.Ordinal)];
    }

    // definition

    [Fact]
    public async Task Keeps_a_notification_refused_by_its_registry_unregistered_and_accepts_the_declared_procedure_afterward()
    {
        (Procedure Procedure, string Detail)[] refusals =
        [
            (Service with { ProcedureName = "other" }, "the metrics registry holds 2/1 as \"echo\", and is given \"other\": another name at its address"),
            (Service with { ProcedureId = 2 }, "the metrics registry holds \"echo\" at 2/1, and is given \"echo\" at 2/2: its name at another address"),
            (Service with { ProcedureId = 2, ProcedureName = "other" }, "the metrics registry's notification families name 1 procedures at most, and 2/2 is one more: past the ceiling"),
        ];

        foreach (var (procedure, detail) in refusals)
        {
            var registry = new MetricsRegistry(new MetricsRegistryOptions { MaximumProcedures = 1 });

            using var declaring = new ScriptedRouter(new RouterClientOptions { MetricsRegistry = registry });

            var held = new ScriptedNotification(Service);

            await declaring.Router.RegisterNotification(held).WaitAsync(Patience, Cancelled);

            using var scripted = new ScriptedRouter(new RouterClientOptions { MetricsRegistry = registry });

            var (router, transport) = (scripted.Router, scripted.Transport);
            var before = registry.Exposition();
            var rejected = new ScriptedNotification(procedure);
            var refusal = await Assert.ThrowsAsync<ArgumentException>(() =>
            {
                return router.RegisterNotification(rejected).WaitAsync(Patience, Cancelled);
            });

            Assert.StartsWith(detail, refusal.Message, StringComparison.Ordinal);
            Assert.False(router.HasNotification(rejected));
            Assert.True(declaring.Router.HasNotification(held));
            Assert.Equal(before, registry.Exposition());
            Assert.Empty(transport.Sent);

            var accepted = new ScriptedNotification(Service);
            var subscribing = await scripted.Subscribe(accepted);

            Assert.True(router.HasNotification(accepted));
            transport.Deliver(ResultOf(1));
            await subscribing.WaitAsync(Patience, Cancelled);
            transport.Deliver(NotificationOf(1));
            await scripted.Settle();

            Assert.Equal([5], accepted.Triggered);
            Assert.Contains("bead_notifications_heard_total{rpc_method=\"2/echo\"} 1", MetricsTests.CountsOf(registry));

            await router.UnregisterNotification(accepted).WaitAsync(Patience, Cancelled);

            Assert.False(router.HasNotification(accepted));
            Assert.True(declaring.Router.HasNotification(held));
            Assert.Empty(scripted.Errors);
            Assert.Empty(declaring.Errors);
            Assert.Empty(declaring.Transport.Sent);
        }
    }

    [Fact]
    public async Task One_registry_given_to_a_client_s_router_and_a_server_s_counts_a_call_at_each_of_its_ends_a_command_among_them()
    {
        var registry = new MetricsRegistry();

        using var link = new Link(registry);

        InteropHandlers.OfferClient(new InteropClient(link.AsClient));
        await RequesterOf(link.ClientServices, "echo")(JsonOf("1")).WaitAsync(Patience, Cancelled);

        // the server asks its client back, by a command, before it answers
        await RequesterOf(link.ClientServices, "ask")(JsonOf("null")).WaitAsync(Patience, Cancelled);

        // ! the server ends a call as its answer is handed to its transport, after the client may
        // have it: wait for the server's loop, behind that hand-off, before reading what it counted
        await link.Server.Gauges().WaitAsync(Patience, Cancelled);

        string[] expected =
        [
            "rpc_client_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"1/echo\",rpc_status_code=\"OK\"} 1",
            "bead_client_call_handled_total{rpc_method=\"1/echo\",rpc_status_code=\"OK\"} 1",
            "bead_client_call_started_total{rpc_method=\"1/echo\"} 1",
            "rpc_server_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"1/echo\",rpc_status_code=\"OK\"} 1",
            "bead_server_call_handled_total{rpc_method=\"1/echo\",rpc_status_code=\"OK\"} 1",
            "bead_server_call_started_total{rpc_method=\"1/echo\"} 1",
            "rpc_client_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"1/ask\",rpc_status_code=\"OK\"} 1",
            "bead_client_call_handled_total{rpc_method=\"1/ask\",rpc_status_code=\"OK\"} 1",
            "bead_client_call_started_total{rpc_method=\"1/ask\"} 1",
            "rpc_server_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"1/ask\",rpc_status_code=\"OK\"} 1",
            "bead_server_call_handled_total{rpc_method=\"1/ask\",rpc_status_code=\"OK\"} 1",
            "bead_server_call_started_total{rpc_method=\"1/ask\"} 1",

            // the command: made by the server, among its client families; answered by the client,
            // among its server families
            "rpc_client_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"1/clock\",rpc_status_code=\"OK\"} 1",
            "bead_client_call_handled_total{rpc_method=\"1/clock\",rpc_status_code=\"OK\"} 1",
            "bead_client_call_started_total{rpc_method=\"1/clock\"} 1",
            "rpc_server_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"1/clock\",rpc_status_code=\"OK\"} 1",
            "bead_server_call_handled_total{rpc_method=\"1/clock\",rpc_status_code=\"OK\"} 1",
            "bead_server_call_started_total{rpc_method=\"1/clock\"} 1",
        ];

        Assert.Equal(expected.Order(StringComparer.Ordinal), CallCountsOf(registry));
    }

    // debugging 2.1
    [Fact]
    public async Task Sends_the_same_bytes_for_a_call_whether_it_is_traced_filtered_and_counted_or_nobody_listens()
    {
        var registry = new MetricsRegistry();
        var told = new List<DebugDirection>();

        using var unheard = new ScriptedRouter();
        using var listened = new ScriptedRouter(new RouterClientOptions { MetricsRegistry = registry });

        // * a filter that keeps every event, over a listener that reads each one
        listened.Router.Debug += DebugFilters.FilterEnvelopeDebug(
            (direction, _) =>
            {
                told.Add(direction);
            },
            new DebugFilter());

        // the same request and its result, played on a router: the bytes it handed its transport
        async Task<List<string>> Played(ScriptedRouter scripted, RouterRequest request)
        {
            var answering = scripted.Router.Request(new byte[] { 1, 2, 3 }, request);

            await scripted.Settle();
            scripted.Transport.Deliver(ResultOf(1));
            await answering.WaitAsync(Patience, Cancelled);
            await scripted.Settle();

            return [.. scripted.Transport.Sent.Select((bytes) =>
            {
                return Convert.ToHexString(bytes.Span);
            })];
        }

        var sent = await Played(unheard, RequestOf());
        var tracedSent = await Played(listened, RequestOf() with { Series = listened.Router.DeclareRequester(Service) });

        Assert.Single(sent);
        Assert.Equal(sent, tracedSent);
        Assert.Equal([DebugDirection.Tx, DebugDirection.Rx], told);
        Assert.Contains(MadeOf(("started_total", "1")), CallCountsOf(registry));
        Assert.Contains(MadeOf(("handled_total", "1"), "OK"), CallCountsOf(registry));
        Assert.Empty(unheard.Errors);
        Assert.Empty(listened.Errors);
    }

    // debugging 2.2 and 2.3
    [Fact]
    public async Task A_debug_listener_that_throws_on_an_envelope_is_reported_and_the_envelope_and_its_call_go_on_every_listener_told()
    {
        using var scripted = new ScriptedRouter();

        var (router, transport) = (scripted.Router, scripted.Transport);
        var failure = new InvalidOperationException("listener bug");
        var told = new List<DebugDirection>();

        router.Debug += (_, _) =>
        {
            throw failure;
        };
        router.Debug += (direction, _) =>
        {
            told.Add(direction);
        };

        var answering = router.Request(ReadOnlyMemory<byte>.Empty, RequestOf());

        transport.Deliver(ResultOf(1));
        Assert.Equal(1u, (await answering.WaitAsync(Patience, Cancelled)).Header.CallId);
        await scripted.Settle();
        Assert.Single(transport.Sent);
        Assert.Equal([DebugDirection.Tx, DebugDirection.Rx], told);
        Assert.Equal([failure, failure], scripted.Errors);
    }

    // spec 15.1; debugging 2.2
    [Fact]
    public async Task Drops_what_an_error_listener_throws_the_next_error_listener_told_and_the_call_goes_on()
    {
        using var scripted = new ScriptedRouter();

        var (router, transport) = (scripted.Router, scripted.Transport);
        var failure = new InvalidOperationException("listener bug");
        var heard = new List<Exception>();
        var isThrown = false;

        // a debug listener that throws on its first envelope alone
        router.Debug += (_, _) =>
        {
            if (!isThrown)
            {
                isThrown = true;

                throw failure;
            }
        };
        router.Error += (_) =>
        {
            throw new InvalidOperationException("an error listener that throws");
        };
        router.Error += heard.Add;

        var answering = router.Request(ReadOnlyMemory<byte>.Empty, RequestOf());

        transport.Deliver(ResultOf(1));

        // * the debug listener's throw told the next error listener, and the throw of the one before
        // it dropped: the call answered with its result
        Assert.Equal(1u, (await answering.WaitAsync(Patience, Cancelled)).Header.CallId);
        await scripted.Settle();
        Assert.Single(transport.Sent);
        Assert.Equal([failure], heard);
    }

    [Fact]
    public async Task Counts_exactly_under_calls_made_at_once_from_many_threads()
    {
        const int Threads = 8;
        const int Calls = 25;
        var registry = new MetricsRegistry();

        using var link = new Link(registry);

        var echo = RequesterOf(link.ClientServices, "echo");

        await Task.WhenAll(Enumerable.Range(0, Threads).Select((thread) =>
        {
            return Task.Run(
                async () =>
                {
                    for (var call = 0; call < Calls; call += 1)
                    {
                        await echo(JsonOf($"{thread}")).WaitAsync(Patience, Cancelled);
                    }
                },
                Cancelled);
        })).WaitAsync(Patience, Cancelled);

        // ! the server ends a call as its answer is handed to its transport, after the client may
        // have it: wait for the server's loop, behind that hand-off, before reading what it counted
        await link.Server.Gauges().WaitAsync(Patience, Cancelled);

        var each = Threads * Calls;

        Assert.Equal(
            [
                $"bead_client_call_handled_total{{rpc_method=\"1/echo\",rpc_status_code=\"OK\"}} {each}",
                $"bead_client_call_started_total{{rpc_method=\"1/echo\"}} {each}",
                $"bead_server_call_handled_total{{rpc_method=\"1/echo\",rpc_status_code=\"OK\"}} {each}",
                $"bead_server_call_started_total{{rpc_method=\"1/echo\"}} {each}",
                $"rpc_client_call_duration_seconds_count{{rpc_system_name=\"bead\",rpc_method=\"1/echo\",rpc_status_code=\"OK\"}} {each}",
                $"rpc_server_call_duration_seconds_count{{rpc_system_name=\"bead\",rpc_method=\"1/echo\",rpc_status_code=\"OK\"}} {each}",
            ],
            CallCountsOf(registry));
    }

    // debugging 9.3, 9.6.1 and 9.6.2
    [Fact]
    public async Task Counts_a_call_refused_before_it_goes_SESSION_REQUIRED_or_DESTINATION_UNREACHABLE_as_started_and_ended_in_the_turn_it_started_and_a_programmer_s_error_or_an_aborted_signal_as_nothing()
    {
        var registry = new MetricsRegistry();

        using var scripted = new ScriptedRouter(new RouterClientOptions { MetricsRegistry = registry });

        var router = scripted.Router;
        var series = router.DeclareRequester(Service);

        scripted.Transport.CarriesCredential = false;

        Task<Exception> Asked(RouterRequest request)
        {
            return Assert.ThrowsAnyAsync<Exception>(() =>
            {
                return router.Request(ReadOnlyMemory<byte>.Empty, request with { Series = series }).WaitAsync(Patience, Cancelled);
            });
        }

        // * every turn of its router held behind a gate, both calls queued, then a read queued right
        // behind them: what each did in its own turn is counted by then, and nothing after
        List<string>? inTheirTurns = null;
        Task<Exception> noSessionAsked;
        Task<Exception> uncarriedAsked;

        using (var gate = new ManualResetEventSlim())
        {
            router.Core.Loop.Post(() =>
            {
                gate.Wait(Patience);
            });

            // OPAQUE with no session known, and an ELSEWHERE its transport cannot carry
            noSessionAsked = Asked(RequestOf(null, Options with { Credential = Credential.Opaque() }));
            uncarriedAsked = Asked(RequestOf(null, Options with { Credential = Credential.Elsewhere("x") }));
            router.Core.Loop.Post(() =>
            {
                inTheirTurns = [.. CallCountsOf(registry).Where((line) =>
                {
                    return line.Contains("rpc_method=\"2/echo\"", StringComparison.Ordinal);
                }).Order(StringComparer.Ordinal)];
            });
            gate.Set();
        }

        var noSession = await noSessionAsked;
        var uncarried = await uncarriedAsked;

        await scripted.Settle();
        Assert.Equal(
            [MadeOf(("handled_total", "1"), "DESTINATION_UNREACHABLE"), MadeOf(("handled_total", "1"), "SESSION_REQUIRED"), MadeOf(("started_total", "2")), MadeOf(("duration_seconds_count", "1"), "DESTINATION_UNREACHABLE"), MadeOf(("duration_seconds_count", "1"), "SESSION_REQUIRED")],
            inTheirTurns);

        using var aborted = new CancellationTokenSource();

        await aborted.CancelAsync();

        // a programmer's error, and a signal aborted already: neither is a call
        Assert.IsType<InvalidOperationException>(await Asked(RequestOf(new ScriptedNotification(Service))));
        Assert.IsType<ArgumentException>(await Asked(RequestOf(null, Options with { Credential = Credential.Jwt("") })));
        Assert.IsType<ArgumentException>(await Asked(RequestOf(null, Options with { Credential = Credential.Elsewhere() })));
        Assert.IsType<ArgumentException>(await Asked(RequestOf(null, Options with { Credential = Credential.Of((CredentialScheme)4, [1]) })));
        Assert.IsType<ArgumentOutOfRangeException>(await Asked(RequestOf(null, Options with { Timeout = TimeSpan.Zero })));
        Assert.IsType<OperationCanceledException>(await Asked(RequestOf(null, Options with { CancellationToken = aborted.Token })));
        Assert.Contains(MadeOf(("started_total", "2")), CallCountsOf(registry));
        Assert.Equal(
            [(ushort)ProtocolCode.SessionRequired, (ushort)ProtocolCode.DestinationUnreachable],
            new[] { noSession, uncarried }.Select((reason) =>
            {
                return Assert.IsType<FailureException>(reason).Code;
            }));
    }

    // debugging 9.3, spec 13.4
    [Fact]
    public async Task Counts_a_call_that_would_present_a_withdrawn_default_as_started_and_ended_in_the_turn_it_started_SESSION_REQUIRED()
    {
        var registry = new MetricsRegistry();

        using var scripted = new ScriptedRouter(new RouterClientOptions { Credential = Credential.Jwt("a.b.c"), MetricsRegistry = registry });

        var (router, transport) = (scripted.Router, scripted.Transport);
        var series = router.DeclareRequester(Service);

        Task<RouterResult> Call()
        {
            return router.Request(ReadOnlyMemory<byte>.Empty, RequestOf() with { Series = series });
        }

        var refused = Call();

        await scripted.Settle();
        transport.Deliver(FailureOf(1, ProtocolCode.SessionRequired));
        Assert.Equal((ushort)ProtocolCode.SessionRequired, (await Assert.ThrowsAsync<FailureException>(() =>
        {
            return refused.WaitAsync(Patience, Cancelled);
        })).Code);

        var withdrawn = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return Call().WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(((ushort)ProtocolCode.SessionRequired, "the default credential was withdrawn"), (withdrawn.Code, withdrawn.Failure.Detail));
        Assert.Equal(
            [MadeOf(("handled_total", "2"), "SESSION_REQUIRED"), MadeOf(("started_total", "2")), MadeOf(("duration_seconds_count", "2"), "SESSION_REQUIRED")],
            CallCountsOf(registry).Where((line) =>
            {
                return line.Contains("rpc_method=\"2/echo\"", StringComparison.Ordinal);
            }).Order(StringComparer.Ordinal));
        Assert.Single(transport.Sent);
    }

    // debugging 9.6.12
    [Fact]
    public async Task Counts_a_call_its_caller_cancels_as_cancelled_and_one_its_transport_refuses_as_an_error()
    {
        var registry = new MetricsRegistry();

        using var scripted = new ScriptedRouter(new RouterClientOptions { MetricsRegistry = registry });
        using var cancelling = new CancellationTokenSource();

        var router = scripted.Router;
        var series = router.DeclareRequester(Service);
        var cancelled = router.Request(ReadOnlyMemory<byte>.Empty, RequestOf(null, Options with { CancellationToken = cancelling.Token }) with { Series = series });

        await scripted.Settle();
        await cancelling.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return cancelled.WaitAsync(Patience, Cancelled);
        });

        scripted.Transport.Refusal = new IOException("this transport refuses");

        Assert.Equal("this transport refuses", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return router.Request(ReadOnlyMemory<byte>.Empty, RequestOf() with { Series = series }).WaitAsync(Patience, Cancelled);
        })).Message);
        Assert.Equal(
            [MadeOf(("handled_total", "1"), "cancelled"), MadeOf(("handled_total", "1"), "error"), MadeOf(("started_total", "2")), MadeOf(("duration_seconds_count", "1"), "cancelled"), MadeOf(("duration_seconds_count", "1"), "error")],
            CallCountsOf(registry).Where((line) =>
            {
                return line.Contains("rpc_method=\"2/echo\"", StringComparison.Ordinal);
            }).Order(StringComparer.Ordinal));
    }

    // spec 9.1; debugging 9.6: what comes first ends the call, though the dispose lets go of it in a
    // later turn
    [Fact]
    public async Task Counts_a_call_whose_signal_ends_after_the_dispose_as_closed_failed_as_disposed_and_one_whose_signal_ended_before_it_as_cancelled()
    {
        foreach (var isSignalFirst in new[] { true, false })
        {
            var registry = new MetricsRegistry();

            using var scripted = new ScriptedRouter(new RouterClientOptions { MetricsRegistry = registry });
            using var ending = new CancellationTokenSource();

            var router = scripted.Router;
            var series = router.DeclareRequester(Service);
            var waiting = router.Request(ReadOnlyMemory<byte>.Empty, RequestOf(null, Options with { CancellationToken = ending.Token }) with { Series = series });

            await scripted.Settle();

            Task disposing;

            // held, so both come before the dispose's own turn
            using var gate = new ManualResetEventSlim();
            router.Core.Loop.Post(() =>
            {
                gate.Wait(Patience, Cancelled);
            });

            if (isSignalFirst)
            {
                await ending.CancelAsync();
                disposing = router.DisposeAsync().AsTask();
                gate.Set();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                {
                    return waiting.WaitAsync(Patience, Cancelled);
                });
            }
            else
            {
                disposing = router.DisposeAsync().AsTask();
                await ending.CancelAsync();
                gate.Set();
                Assert.Equal("the router was disposed before the answer", (await Assert.ThrowsAsync<DisconnectException>(() =>
                {
                    return waiting.WaitAsync(Patience, Cancelled);
                })).Message);
            }

            await disposing.WaitAsync(Patience, Cancelled);
            var status = isSignalFirst ? "cancelled" : "closed";
            Assert.Equal(
                [MadeOf(("handled_total", "1"), status), MadeOf(("started_total", "1")), MadeOf(("duration_seconds_count", "1"), status)],
                CallCountsOf(registry).Where((line) =>
                {
                    return line.Contains("rpc_method=\"2/echo\"", StringComparison.Ordinal);
                }).Order(StringComparer.Ordinal));

            // its peer told, as of any call cancelled (spec 10.1)
            Assert.Equal(isSignalFirst ? [EnvelopeKind.Request, EnvelopeKind.Cancel] : [EnvelopeKind.Request], scripted.Transport.Envelopes.Select((envelope) =>
            {
                return envelope.Kind;
            }));
        }
    }

    // debugging 9.7
    [Fact]
    public async Task Counts_a_call_to_a_client_not_open_by_its_transport_state_error_before_the_open_and_closed_after_it()
    {
        var registry = new MetricsRegistry();

        using var scripted = new ScriptedRouter(new RouterClientOptions { MetricsRegistry = registry });

        var router = scripted.Router;
        var series = router.DeclareRequester(Service);
        var failures = new List<(string Name, ReadyState? Got, string Message)>();

        foreach (var readyState in new[] { ReadyState.Uninitialized, ReadyState.Connecting, ReadyState.Closing, ReadyState.Closed, ReadyState.Reconnecting, ReadyState.Open })
        {
            scripted.Transport.ReadyState = readyState;
            // * open, its connection already let go: a close's refusal too
            scripted.Transport.Refusal = readyState == ReadyState.Open ? NotOpen.Of(ReadyState.Open) : null;

            var reason = await Assert.ThrowsAnyAsync<Exception>(() =>
            {
                return router.Request(ReadOnlyMemory<byte>.Empty, RequestOf() with { Series = series }).WaitAsync(Patience, Cancelled);
            });

            failures.Add((reason.GetType().Name, (reason as ReadyStateException)?.Got, reason.Message));
        }

        // * before its open, its ready state's refusal; once its state is a close's, a disconnection
        Assert.Equal(
            [
                (nameof(ReadyStateException), ReadyState.Uninitialized, "the transport client is uninitialized, not open"),
                (nameof(ReadyStateException), ReadyState.Connecting, "the transport client is connecting, not open"),
                (nameof(DisconnectException), null, "the transport client is closing, not open"),
                (nameof(DisconnectException), null, "the transport client is closed, not open"),
                (nameof(DisconnectException), null, "the transport client is reconnecting, not open"),
                (nameof(DisconnectException), null, "the transport client lost its connection, not open"),
            ],
            failures);
        Assert.Equal(
            [MadeOf(("handled_total", "4"), "closed"), MadeOf(("handled_total", "2"), "error"), MadeOf(("started_total", "6")), MadeOf(("duration_seconds_count", "4"), "closed"), MadeOf(("duration_seconds_count", "2"), "error")],
            CallCountsOf(registry).Where((line) =>
            {
                return line.Contains("rpc_method=\"2/echo\"", StringComparison.Ordinal);
            }).Order(StringComparer.Ordinal));

        // the kit records the send it refuses open, the one call that reached its transport
        Assert.Single(scripted.Transport.Sent);
    }

    // debugging 9.1.6, 10.2 and 10.3.3
    [Fact]
    public async Task Counts_a_notification_heard_under_a_subscription_it_holds_and_a_subscription_dropped_at_this_end_by_the_failure_that_ends_it_or_with_its_connection_never_by_its_own_cancel()
    {
        var registry = new MetricsRegistry();

        using var scripted = new ScriptedRouter(new RouterClientOptions { MetricsRegistry = registry });

        var transport = scripted.Transport;
        var notification = new ScriptedNotification(Service);
        var other = new ScriptedNotification(Service with { ProcedureId = 2, ProcedureName = "other" });

        // answered, its subscription hears a notification; one under no subscription is reported
        var subscribing = await scripted.Subscribe(notification);

        transport.Deliver(ResultOf(1));
        await subscribing.WaitAsync(Patience, Cancelled);
        transport.Deliver(NotificationOf(1));
        transport.Deliver(NotificationOf(9));
        await scripted.Settle();

        // a failure on its call id once answered drops it, by its code
        transport.Deliver(FailureOf(1, ProtocolCode.CapacityExceeded));
        await scripted.Settle();

        // subscribed again, its own cancel drops nothing
        var again = await scripted.Subscribe(notification);

        transport.Deliver(ResultOf(3));
        await again.WaitAsync(Patience, Cancelled);
        await scripted.Router.UnregisterNotification(notification).WaitAsync(Patience, Cancelled);

        // and again, a close drops it as closed; a subscription not yet answered, none
        var last = await scripted.Subscribe(notification);

        transport.Deliver(ResultOf(5));
        await last.WaitAsync(Patience, Cancelled);
        _ = await scripted.Subscribe(other);
        transport.CloseConnection();
        await scripted.Settle();

        Assert.Equal([nameof(ProtocolCode.SubscriptionUnknown)], CodesOf(scripted.Errors));
        Assert.Equal(
            [
                "bead_client_subscriptions_dropped_total{rpc_method=\"2/echo\",error_type=\"CAPACITY_EXCEEDED\",rpc_status_code=\"CAPACITY_EXCEEDED\"} 1",
                "bead_client_subscriptions_dropped_total{rpc_method=\"2/echo\",error_type=\"closed\",rpc_status_code=\"closed\"} 1",
                "bead_notifications_heard_total{rpc_method=\"2/echo\"} 1",
            ],
            MetricsTests.CountsOf(registry).Where((line) =>
            {
                return line.StartsWith("bead_notifications_", StringComparison.Ordinal) || line.StartsWith("bead_client_subscriptions_", StringComparison.Ordinal);
            }));
    }

    // debugging 11.4
    [Fact]
    public async Task Observes_a_call_on_a_clock_whose_monotonic_reading_moves_by_100_µs_as_a_browser_s_does_as_0_or_100_µs()
    {
        var registry = new MetricsRegistry();
        var fine = new FakeTimeProvider();

        using var scripted = new ScriptedRouter(new RouterClientOptions { Clock = new SteppedTime(fine), MetricsRegistry = registry });

        var (router, transport) = (scripted.Router, scripted.Transport);
        var series = router.DeclareRequester(Service);

        // a call of 30 µs, from where the clock is now
        async Task CallOf30(uint callId)
        {
            var answering = router.Request(ReadOnlyMemory<byte>.Empty, RequestOf() with { Series = series });

            await scripted.Settle();
            fine.Advance(TimeSpan.FromMicroseconds(30));
            transport.Deliver(ResultOf(callId));
            await answering.WaitAsync(Patience, Cancelled);
            await scripted.Settle();
        }

        // within one step of the reading, then across one
        await CallOf30(1);
        fine.Advance(TimeSpan.FromMicroseconds(50));
        await CallOf30(3);

        var lines = registry.Exposition().Text.Split('\n');

        Assert.Equal(
            [
                MadeOf(("handled_total", "2"), "OK"),
                MadeOf(("started_total", "2")),
                MadeOf(("duration_seconds_sum", "0.0001"), "OK"),
                MadeOf(("duration_seconds_count", "2"), "OK"),
            ],
            lines.Where((line) =>
            {
                return (line.StartsWith("bead_client_call_", StringComparison.Ordinal) || line.StartsWith("rpc_client_call_", StringComparison.Ordinal))
                    && line.Contains("rpc_method=\"2/echo\"", StringComparison.Ordinal)
                    && !line.Contains("_bucket{", StringComparison.Ordinal)
                    && !line.EndsWith(" 0", StringComparison.Ordinal);
            }));

        // both calls fall in the 100 µs bucket
        string BucketOf(string le, int count)
        {
            return $"rpc_client_call_duration_seconds_bucket{{rpc_system_name=\"bead\",rpc_method=\"2/echo\",rpc_status_code=\"OK\",le=\"{le}\"}} {count}";
        }

        Assert.Equal(
            [BucketOf("0.0001", 2), BucketOf("0.00025", 2), BucketOf("0.0005", 2), BucketOf("0.001", 2), BucketOf("0.0025", 2)],
            lines.Where((line) =>
            {
                return line.StartsWith("rpc_client_call_duration_seconds_bucket{rpc_system_name=\"bead\",rpc_method=\"2/echo\"", StringComparison.Ordinal);
            }).Take(5));
    }

    // a clock whose monotonic reading moves by 100 µs, as W3C High Resolution Time coarsens a
    // browser's: 10,000 steps a second, on a fake clock's time, which only a test moves
    private sealed class SteppedTime(FakeTimeProvider fine) : TimeProvider
    {
        public override long TimestampFrequency
        {
            get
            {
                return 10_000;
            }
        }

        public override long GetTimestamp()
        {
            return fine.GetUtcNow().UtcTicks / (TimeSpan.TicksPerSecond / 10_000);
        }

        public override DateTimeOffset GetUtcNow()
        {
            return fine.GetUtcNow();
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            return fine.CreateTimer(callback, state, dueTime, period);
        }
    }
}
