namespace Bead.Tests;

/// <summary>
/// <see cref="RouterCore"/>'s gates (spec/debugging.md, section 9): where a call it makes and a call
/// it answers start and end, what each counts, and what counting costs — two readings of its clock
/// a call, and not a byte more — on a core given what its router attached to a registry, the test
/// its peer.
/// </summary>
public sealed partial class RouterCoreTests
{
    // helpers

    // a call of the core's own: the procedure echo, its time and its series
    private static CoreRequest CountedCallOf((ProcedureSeries? Series, TimeSpan Timeout) counted)
    {
        return new CoreRequest
        {
            ConnectionHandle = Handle,
            Options = new ResolvedRequestOptions { Timeout = counted.Timeout },
            Procedure = Echo,
            Series = counted.Series,
        };
    }

    // the lines of the client families a series of echo's counted, by their labels' tail and value
    private static List<string> MadeOf(MetricsRegistry registry)
    {
        const string Labels = "rpc_method=\"1/echo\"";

        return [.. MetricsTests.CountsOf(registry).Where((line) =>
        {
            return (line.StartsWith("bead_client_", StringComparison.Ordinal) || line.StartsWith("rpc_client_", StringComparison.Ordinal)) && line.Contains(Labels, StringComparison.Ordinal);
        }).Select((line) =>
        {
            return line.Replace("rpc_system_name=\"bead\",", "", StringComparison.Ordinal).Replace($"{Labels},", "", StringComparison.Ordinal).Replace(Labels, "", StringComparison.Ordinal);
        })];
    }

    // the time a call of the core's own takes, in whole microseconds, as its _sum writes it
    private static string SumOf(MetricsRegistry registry, string status)
    {
        return registry.Exposition().Text.Split('\n').Single((line) =>
        {
            return line.StartsWith("rpc_client_call_duration_seconds_sum{rpc_system_name=\"bead\",rpc_method=\"1/echo\"", StringComparison.Ordinal)
                && line.Contains($"rpc_status_code=\"{status}\"", StringComparison.Ordinal);
        });
    }

    private sealed record AnsweringCounts
    {
        public required int Started { get; init; }

        public required string SecondsPerCall { get; init; }

        public Dictionary<string, int> Endings { get; init; } = [];
    }

    private static void AssertAnsweringCounts(MetricsRegistry registry, AnsweringCounts counts)
    {
        const string Labels = "rpc_method=\"1/echo\"";
        var expected = new List<string>();

        if (counts.Started > 0)
        {
            expected.Add($"bead_server_call_started_total{{{Labels}}} {counts.Started}");
        }

        foreach (var (ending, count) in counts.Endings)
        {
            var status = ending == "result" ? "OK" : ending;
            var error = status == "error" ? ",error_type=\"error\"" : "";
            var labels = $"{Labels}{error},rpc_status_code=\"{status}\"";
            expected.Add($"bead_server_call_handled_total{{{labels}}} {count}");
            expected.Add($"rpc_server_call_duration_seconds_count{{rpc_system_name=\"bead\",{labels}}} {count}");

            if (counts.SecondsPerCall != "0")
            {
                expected.Add($"rpc_server_call_duration_seconds_sum{{rpc_system_name=\"bead\",{labels}}} {counts.SecondsPerCall}");
            }
        }

        var actual = registry.Exposition().Text.Split('\n', StringSplitOptions.RemoveEmptyEntries).Where((line) =>
        {
            return (line.StartsWith("bead_server_call_", StringComparison.Ordinal) || line.StartsWith("rpc_server_call_", StringComparison.Ordinal))
                && line.Contains(Labels, StringComparison.Ordinal)
                && !line.Contains("_bucket{", StringComparison.Ordinal)
                && !line.EndsWith(" 0", StringComparison.Ordinal);
        });

        Assert.Equal(expected.Order(StringComparer.Ordinal), actual.Order(StringComparer.Ordinal));
    }

    [Fact]
    public async Task Counts_no_ending_for_an_absent_call_or_a_stale_header_on_a_replacement_call()
    {
        var registry = new MetricsRegistry();
        var port = new CountedPort((RouterSide.Server, registry));
        using var core = port.Core;
        var resolver = new Held(core);

        core.RegisterResolver(resolver);
        await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return core.Respond(RouterAnswer.OfPayload(ReadOnlyMemory<byte>.Empty), new AnswerTarget(Handle, RequestOf(1))).WaitAsync(Patience, TestContext.Current.CancellationToken);
        });
        AssertAnsweringCounts(registry, new AnsweringCounts { Started = 0, SecondsPerCall = "0" });
        port.Deliver(new Envelope { Header = RequestOf(1) });
        await port.Loop.WhenIdle();

        var first = resolver.Requests[0].Header;

        await core.Respond(RouterAnswer.OfPayload(ReadOnlyMemory<byte>.Empty), new AnswerTarget("b", first)).WaitAsync(Patience, TestContext.Current.CancellationToken);
        await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return core.Respond(RouterAnswer.OfPayload(ReadOnlyMemory<byte>.Empty), new AnswerTarget(Handle, first with { })).WaitAsync(Patience, TestContext.Current.CancellationToken);
        });
        AssertAnsweringCounts(registry, new AnsweringCounts { Started = 1, SecondsPerCall = "0" });
        port.Deliver(new Envelope { Header = new CancelHeader { CallId = 1 } });
        await port.Loop.WhenIdle();
        await core.Respond(RouterAnswer.OfPayload(ReadOnlyMemory<byte>.Empty), new AnswerTarget(Handle, first)).WaitAsync(Patience, TestContext.Current.CancellationToken);
        port.Deliver(new Envelope { Header = RequestOf(1) });
        await port.Loop.WhenIdle();
        await core.Respond(RouterAnswer.OfPayload(ReadOnlyMemory<byte>.Empty), new AnswerTarget(Handle, first)).WaitAsync(Patience, TestContext.Current.CancellationToken);
        await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return core.Respond(RouterAnswer.OfPayload(ReadOnlyMemory<byte>.Empty), new AnswerTarget(Handle, RequestOf(3))).WaitAsync(Patience, TestContext.Current.CancellationToken);
        });

        var replacement = resolver.Requests[1].Header;

        Assert.Equal(1, core.Gauges().Counts["answeringCalls"]);
        AssertAnsweringCounts(registry, new AnsweringCounts { Started = 2, SecondsPerCall = "0", Endings = new() { ["cancelled"] = 1 } });
        await core.Respond(RouterAnswer.OfPayload(ReadOnlyMemory<byte>.Empty), new AnswerTarget(Handle, replacement)).WaitAsync(Patience, TestContext.Current.CancellationToken);
        await core.Respond(RouterAnswer.OfPayload(ReadOnlyMemory<byte>.Empty), new AnswerTarget(Handle, replacement)).WaitAsync(Patience, TestContext.Current.CancellationToken);
        Assert.Equal(0, core.Gauges().Counts["answeringCalls"]);
        AssertAnsweringCounts(registry, new AnsweringCounts { Started = 2, SecondsPerCall = "0", Endings = new() { ["cancelled"] = 1, ["result"] = 1 } });
    }

    [Fact]
    public async Task Count_a_call_opened_with_a_series_once_as_its_end_says_else_cancelled_as_it_is_taken_closed_with_its_connection_an_error_as_it_is_closed_unanswered()
    {
        var registry = new MetricsRegistry();
        var port = new CountedPort((RouterSide.Server, registry));
        using var core = port.Core;
        var resolver = new Held(core);

        core.RegisterResolver(resolver);

        foreach (var (callId, connectionHandle) in new[] { (1u, Handle), (3u, Handle), (5u, "b"), (7u, Handle) })
        {
            core.Receive(EnvelopeCodec.WriteEnvelope(new Envelope { Header = RequestOf(callId) }), connectionHandle);
        }

        await port.Loop.WhenIdle();
        AssertAnsweringCounts(registry, new AnsweringCounts { Started = 4, SecondsPerCall = "0" });
        await port.Clock.Advance(TimeSpan.FromMilliseconds(2));

        var result = resolver.Requests.Single((request) => { return request.Header.CallId == 1; });
        var resultTarget = new AnswerTarget(result.ConnectionHandle, result.Header);

        await core.Respond(RouterAnswer.OfPayload(ReadOnlyMemory<byte>.Empty), resultTarget).WaitAsync(Patience, TestContext.Current.CancellationToken);
        await core.Respond(RouterAnswer.OfPayload(ReadOnlyMemory<byte>.Empty), resultTarget).WaitAsync(Patience, TestContext.Current.CancellationToken);
        AssertAnsweringCounts(registry, new AnsweringCounts { Started = 4, SecondsPerCall = "0.002", Endings = new() { ["result"] = 1 } });
        port.Deliver(new Envelope { Header = new CancelHeader { CallId = 3 } });
        await port.Loop.WhenIdle();
        AssertAnsweringCounts(registry, new AnsweringCounts { Started = 4, SecondsPerCall = "0.002", Endings = new() { ["result"] = 1, ["cancelled"] = 1 } });
        core.RejectPending("b closed", "b");
        await port.Loop.WhenIdle();
        AssertAnsweringCounts(registry, new AnsweringCounts { Started = 4, SecondsPerCall = "0.002", Endings = new() { ["result"] = 1, ["cancelled"] = 1, ["closed"] = 1 } });

        var unanswered = resolver.Requests.Single((request) => { return request.Header.CallId == 7; });
        var broken = new IOException("the answer cannot be handed off");

        port.Thrown = broken;
        Assert.Same(broken, await Assert.ThrowsAsync<IOException>(() =>
        {
            return core.Respond(RouterAnswer.OfPayload(ReadOnlyMemory<byte>.Empty), new AnswerTarget(unanswered.ConnectionHandle, unanswered.Header)).WaitAsync(Patience, TestContext.Current.CancellationToken);
        }));
        Assert.Equal(0, core.Gauges().Counts["answeringCalls"]);
        AssertAnsweringCounts(registry, new AnsweringCounts { Started = 4, SecondsPerCall = "0.002", Endings = new() { ["result"] = 1, ["cancelled"] = 1, ["closed"] = 1, ["error"] = 1 } });
    }

    // definition

    // debugging 9.2 and 9.4.21
    [Fact]
    public async Task Count_a_call_answered_whose_answer_its_transport_throws_on_as_an_error_and_one_its_transport_rejects_once_it_has_it_as_answered()
    {
        var registry = new MetricsRegistry();
        var port = new CountedPort((RouterSide.Server, registry));
        var core = port.Core;

        core.RegisterResolver(new Answering(core));

        // thrown as it is handed the answer: nothing went; rejected once it had it: it went
        port.Thrown = new IOException("this transport throws");
        port.Deliver(new Envelope { Header = new RequestHeader { CallId = 1, ServiceId = Echo.ServiceId, ProcedureId = Echo.ProcedureId }, Payload = new byte[] { 1 } });
        await port.Loop.WhenIdle();
        port.Thrown = null;
        port.Refusal = new IOException("this transport rejects");
        port.Deliver(new Envelope { Header = new RequestHeader { CallId = 3, ServiceId = Echo.ServiceId, ProcedureId = Echo.ProcedureId }, Payload = new byte[] { 1 } });
        await port.Loop.WhenIdle();

        Assert.Equal(
            [
                "bead_server_call_handled_total{rpc_method=\"1/echo\",rpc_status_code=\"OK\"} 1",
                "bead_server_call_handled_total{rpc_method=\"1/echo\",error_type=\"error\",rpc_status_code=\"error\"} 1",
                "bead_server_call_started_total{rpc_method=\"1/echo\"} 2",
                "rpc_server_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"1/echo\",rpc_status_code=\"OK\"} 1",
                "rpc_server_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"1/echo\",error_type=\"error\",rpc_status_code=\"error\"} 1",
            ],
            MetricsTests.CountsOf(registry).Where((line) =>
            {
                return !line.Contains("_bucket{", StringComparison.Ordinal);
            }));
    }

    // debugging 11.4
    [Fact]
    public async Task Holds_a_duration_in_whole_microseconds_its_fraction_dropped_a_TimeSpan_s_ticks_over_10()
    {
        var registry = new MetricsRegistry();
        var port = new CountedPort((RouterSide.Client, registry));
        var core = port.Core;
        var series = port.DeclareRequester(Echo);

        // 1.9 µs, then 30.6 ms: 1 and 30,600 whole microseconds, 0.030601 s together
        foreach (var (callId, ticks) in new[] { (1u, 19L), (3u, 306_000L) })
        {
            var call = core.Request(new byte[1], CountedCallOf((series, Timeout.InfiniteTimeSpan)));

            await port.Loop.WhenIdle();
            await port.Clock.Advance(TimeSpan.FromTicks(ticks));
            port.Deliver(ResultOf(callId));
            await call.WaitAsync(Patience, TestContext.Current.CancellationToken);
        }

        Assert.EndsWith("} 0.030601", SumOf(registry, "OK"), StringComparison.Ordinal);
        Assert.Contains(
            "rpc_client_call_duration_seconds_bucket{rpc_system_name=\"bead\",rpc_method=\"1/echo\",rpc_status_code=\"OK\",le=\"0.0001\"} 1",
            registry.Exposition().Text.Split('\n'));
    }

    [Fact]
    public async Task Counts_an_unreadable_request_once_when_its_refusal_transport_throws_or_rejects()
    {
        foreach (var isThrown in new[] { true, false })
        {
            var registry = new MetricsRegistry();
            var port = new CountedPort((RouterSide.Server, registry));
            var failure = new IOException("the refusal transport failed");
            using var core = port.Core;
            var unreadable = Vectors.FromHexadecimal("A1 10 00 02 00 00 00 01");

            port.Thrown = isThrown ? failure : null;
            port.Refusal = isThrown ? null : failure;
            core.Receive(unreadable, Handle);
            for (var round = 0; round < 3; round += 1)
            {
                await port.Loop.WhenIdle().WaitAsync(Patience, TestContext.Current.CancellationToken);
            }

            Assert.Equal(isThrown ? 0 : 1, port.Sent.Count);
            Assert.Same(failure, Assert.Single(port.Reports, (reason) => { return ReferenceEquals(reason, failure); }));
            Assert.Equal(0, core.Gauges().Counts["answeringCalls"]);

            port.Thrown = null;
            port.Refusal = null;
            core.Receive(unreadable, Handle);
            await port.Loop.WhenIdle().WaitAsync(Patience, TestContext.Current.CancellationToken);

            Assert.Equal(isThrown ? 1 : 2, port.Sent.Count);
            var answer = EnvelopeCodec.ReadEnvelope(port.Sent[^1].Span, new EnvelopeReadOptions { Side = RouterSide.Client });

            Assert.Equal(new FailureHeader { CallId = 1 }, answer!.Header);
            Assert.Equal(Failure.OfProtocol(ProtocolCode.EnvelopeMalformed, "a 0x10 header of flags 0x00 is 12 bytes, not 8 of 8"), answer.Failure);
            Assert.Equal(0, core.Gauges().Counts["answeringCalls"]);
            Assert.Equal(
                new[]
                {
                    "bead_server_call_started_total{rpc_method=\"_OTHER\"} 2",
                    $"bead_server_call_handled_total{{rpc_method=\"_OTHER\",rpc_status_code=\"ENVELOPE_MALFORMED\"}} {(isThrown ? 1 : 2)}",
                    $"rpc_server_call_duration_seconds_count{{rpc_system_name=\"bead\",rpc_method=\"_OTHER\",rpc_status_code=\"ENVELOPE_MALFORMED\"}} {(isThrown ? 1 : 2)}",
                }.Concat(isThrown
                    ? [
                        "bead_server_call_handled_total{rpc_method=\"_OTHER\",error_type=\"error\",rpc_status_code=\"error\"} 1",
                        "rpc_server_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"_OTHER\",error_type=\"error\",rpc_status_code=\"error\"} 1",
                    ]
                    : []).Order(StringComparer.Ordinal),
                MetricsTests.CountsOf(registry).Where((line) => { return !line.Contains("_bucket{", StringComparison.Ordinal) && !line.Contains("_sum{", StringComparison.Ordinal); }).Order(StringComparer.Ordinal));
        }
    }

    [Fact]
    public async Task Count_a_call_that_carries_no_series_under_other_and_a_router_given_no_registry_counts_nothing()
    {
        var registry = new MetricsRegistry();
        var counted = new CountedPort((RouterSide.Server, registry));
        var uncounted = new CountedPort((RouterSide.Server, null));

        // a series another registry gave counts there alone; one given by none, nowhere
        _ = counted.Core.Request(new byte[1], CountedCallOf((null, Timeout.InfiniteTimeSpan)));
        _ = uncounted.Core.Request(new byte[1], CountedCallOf((counted.DeclareRequester(Echo), Timeout.InfiniteTimeSpan)));
        await counted.Loop.WhenIdle();
        await uncounted.Loop.WhenIdle();

        Assert.Equal(["bead_client_call_started_total{rpc_method=\"_OTHER\"} 1"], MetricsTests.CountsOf(registry));
    }

    // debugging 3.3, 3.4 and 3.5
    [Fact]
    public async Task Read_the_monotonic_clock_twice_more_for_a_counted_call_than_for_one_counted_nothing_once_at_each_of_its_gates_and_the_wall_clock_never()
    {
        var registry = new MetricsRegistry();

        // a call made and a call answered, each on a core given a registry and on one given none
        async Task<(int Wall, int Monotonic)[]> ReadingsOf(MetricsRegistry? given)
        {
            var client = new CountedPort((RouterSide.Client, given));
            var server = new CountedPort((RouterSide.Server, given));
            var made = client.Core.Request(new byte[1], CountedCallOf((client.DeclareRequester(Echo), Timeout.InfiniteTimeSpan)));

            server.Core.RegisterResolver(new Answering(server.Core));
            await client.Loop.WhenIdle();
            client.Deliver(ResultOf(1));
            server.Deliver(new Envelope { Header = new RequestHeader { CallId = 1, ServiceId = Echo.ServiceId, ProcedureId = Echo.ProcedureId }, Payload = new byte[] { 1 } });
            await made.WaitAsync(Patience, TestContext.Current.CancellationToken);
            await server.Loop.WhenIdle();
            Assert.Single(server.Sent);

            return [(client.Clock.Readings.Wall, client.Clock.Readings.Monotonic), (server.Clock.Readings.Wall, server.Clock.Readings.Monotonic)];
        }

        // the monotonic clock alone, twice a call, and never the wall clock (spec/debugging.md 3.3)
        var uncounted = await ReadingsOf(null);
        var counted = await ReadingsOf(registry);
        Assert.Equal([(0, 0), (0, 0)], uncounted);
        Assert.Equal([(0, 2), (0, 2)], counted);
        Assert.Equal(0, uncounted.Sum((reading) => { return reading.Monotonic; }));
        Assert.Equal(4, counted.Sum((reading) => { return reading.Monotonic; }));
    }

    // debugging 3.3 and 3.4
    [Fact]
    public async Task Allocates_not_a_byte_more_for_a_call_it_counts_than_for_one_it_does_not()
    {
        // what a call made and a call answered allocate on the router's thread, from the request
        // taken to the answer settled: the least of eight rounds, since what else runs on the thread
        // only ever adds bytes, and the first rounds allocate what is allocated once and for all
        async Task<(long Made, long Answered)> AllocatedOf(MetricsRegistry? given)
        {
            var client = new CountedPort((RouterSide.Client, given));
            var server = new CountedPort((RouterSide.Server, given));
            var series = client.DeclareRequester(Echo);
            var request = EnvelopeCodec.WriteEnvelope(new Envelope
            {
                Header = new RequestHeader { CallId = 1, ServiceId = Echo.ServiceId, ProcedureId = Echo.ProcedureId },
                Payload = new byte[] { 1 },
            });
            var (made, answered) = (long.MaxValue, long.MaxValue);

            server.Core.RegisterResolver(new Answering(server.Core));

            for (var round = 0; round < 8; round += 1)
            {
                // the result of the call this round draws: the next odd call id
                var result = EnvelopeCodec.WriteEnvelope(ResultOf((uint)((2 * round) + 1)));
                var before = 0L;

                await client.Core.Loop.Run(() =>
                {
                    before = GC.GetAllocatedBytesForCurrentThread();

                    var call = client.Core.Request(new byte[1], CountedCallOf((series, Timeout.InfiniteTimeSpan)));

                    // its result read in the turn after, on the same thread, then the bytes counted
                    client.Core.Receive(result, Handle);
                    client.Core.Post(() =>
                    {
                        made = Math.Min(made, GC.GetAllocatedBytesForCurrentThread() - before);
                    });

                    return call;
                }).WaitAsync(Patience, TestContext.Current.CancellationToken);

                await client.Loop.WhenIdle();
                await server.Core.Loop.Run(() =>
                {
                    before = GC.GetAllocatedBytesForCurrentThread();
                    server.Core.Receive(request, Handle);

                    // counted once its resolver answered, which its request queued behind this
                    server.Core.Post(() =>
                    {
                        server.Core.Post(() =>
                        {
                            answered = Math.Min(answered, GC.GetAllocatedBytesForCurrentThread() - before);
                        });
                    });

                    return Task.FromResult(0);
                }).WaitAsync(Patience, TestContext.Current.CancellationToken);
                await server.Loop.WhenIdle();
            }

            Assert.Equal(8, server.Sent.Count);

            return (made, answered);
        }

        var uncounted = await AllocatedOf(null);

        Assert.True(uncounted is { Made: > 0, Answered: > 0 });
        Assert.Equal(uncounted, await AllocatedOf(new MetricsRegistry()));
    }

    // a resolver of echo that answers each request at once, through its core, on the core's scheduler
    private sealed class Answering(RouterCore core) : IRequestResolver
    {
        public Procedure Procedure
        {
            get
            {
                return Echo;
            }
        }

        public int? MaximumPayloadBytes
        {
            get
            {
                return null;
            }
        }

        public Failure? Admit(AdmissionRequest request)
        {
            return null;
        }

        public Task Handle(RequestResolverProps props)
        {
            return core.Respond(RouterAnswer.OfPayload(props.Payload), new AnswerTarget(props.ConnectionHandle, props.Header));
        }
    }

    // a core of a side, counting through a registry attached to its side as its router attaches it,
    // or through none, whose peer is the test: what it sends is kept, a send refused once a refusal
    // is set; its connection open, carrying a credential and secure until the test says otherwise;
    // on a clock that counts its readings, and on one scheduler, its resolvers' too
    private sealed class CountedPort : IRouterCorePort
    {
        private RouterCore? _core;

        public CountedPort((RouterSide Side, MetricsRegistry? Registry) built)
        {
            Side = built.Side;
            Metrics = built.Registry?.Give();
            Clock = new SteppingClock(DateTimeOffset.UnixEpoch) { Settle = Loop.WhenIdle };
        }

        public RouterSide Side { get; }

        // what its core counts through, as a router given the registry hands it to its core
        public RouterSeries? Metrics { get; }

        // settled once its core is idle, before and after each timer it fires
        public SteppingClock Clock { get; }

        public SerialScheduler Loop { get; } = new();

        // the last call id its core draws: its side's last when none
        public uint? LastCallId { get; init; }

        public RouterCore Core
        {
            get
            {
                return _core ??= new RouterCore(
                    this,
                    new RouterCoreOptions
                    {
                        Clock = Clock,
                        LastCallId = LastCallId,
                        Limits = Chunked,
                        Metrics = Metrics,
                        ResolverScheduler = Loop,
                        Scheduler = Loop,
                    });
            }
        }

        // a requester of a procedure declared as its router declares one, and its series; none
        // counting through none
        public ProcedureSeries? DeclareRequester(Procedure procedure)
        {
            return Metrics is { } metrics ? new ProcedureSeries(metrics.DeclareRequester(procedure)) : null;
        }

        public List<ReadOnlyMemory<byte>> Sent { get; } = [];

        public List<Exception> Reports { get; } = [];

        // what a send rejects with once it was handed the envelope, and what it throws as it is
        // handed it, while set
        public Exception? Refusal { get; set; }

        public Exception? Thrown { get; set; }

        public bool IsConnected { get; set; } = true;

        public bool IsCarrying { get; set; } = true;

        public bool IsSecureConnection { get; set; } = true;

        public void Deliver(Envelope envelope)
        {
            Core.Receive(EnvelopeCodec.WriteEnvelope(envelope), Handle);
        }

        public bool IsOpen(string connectionHandle)
        {
            return IsConnected;
        }

        public bool Carries(string credential, string connectionHandle)
        {
            return IsCarrying;
        }

        public bool IsSecure(string connectionHandle)
        {
            return IsSecureConnection;
        }

        public void Report(Exception reason, string? connectionHandle)
        {
            Reports.Add(reason);
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            if (Thrown is { } thrown)
            {
                throw thrown;
            }

            Sent.Add(message.Bytes.ToArray());

            return Refusal is { } refusal ? Task.FromException(refusal) : Task.CompletedTask;
        }
    }
}
