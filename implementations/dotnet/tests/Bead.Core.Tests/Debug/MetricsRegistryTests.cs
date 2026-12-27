namespace Bead.Tests;

/// <summary>
/// <see cref="MetricsRegistry"/>: what <c>spec/metrics.json</c> leaves to the twins — its refusals'
/// sentences, a name holding a lone surrogate, its ceiling — and the routers and the manager that
/// declare to it, refusing as they are made what it refuses.
/// </summary>
public sealed class MetricsRegistryTests
{
    [Fact]
    public void Counts_a_protocol_failure_outside_a_resolvers_family_as_procedure_failed()
    {
        var registry = new MetricsRegistry();
        var series = registry.Give().DeclareResolver(Echo, false).Calls;
        series.Start();
        series.End((CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.EnvelopeMalformed)), 7);
        Assert.Contains("bead_server_call_handled_total{rpc_method=\"1/echo\",error_type=\"PROCEDURE_FAILED\",rpc_status_code=\"PROCEDURE_FAILED\"} 1", registry.Exposition().Text.Split('\n'));
    }

    // constants

    private static readonly Procedure Echo = new() { ServiceId = 1, ProcedureId = 1, ProcedureName = "echo", ServiceRevision = 1 };

    // helpers

    private static RouterServer ServerOf(MetricsRegistry registry)
    {
        return new RouterServer(new Unconnected(), new RouterServerOptions { MetricsRegistry = registry });
    }

    // definition

    [Fact]
    public void Copies_the_buckets_of_the_results_and_of_the_ends_that_counted_alone()
    {
        var series = new MetricsRegistry().Give().DeclareResolver(Echo, false).Calls;

        int[] Copied()
        {
            return [.. series.Read().Ends.Index().Where((end) =>
            {
                return end.Item.Buckets is not null;
            }).Select((end) =>
            {
                return end.Index;
            })];
        }

        Assert.Equal([0], Copied());

        series.Start();
        series.End((CallOutcome.Cancelled, null), 0);

        Assert.Equal([0, series.Table.ColumnOf((CallOutcome.Cancelled, null))], Copied());
    }

    [Fact]
    public void Shares_notification_counts_across_repeated_declarations_and_keeps_another_procedure_separate()
    {
        var registry = new MetricsRegistry();
        var first = registry.Give().DeclareResolver(Echo, true).Notifying;
        var second = registry.Give().DeclareResolver(Echo with { ServiceRevision = 2 }, true).Notifying;
        var other = registry.Give().DeclareResolver(Echo with { ProcedureId = 2, ProcedureName = "other" }, true).Notifying;

        Assert.NotNull(first);
        Assert.NotNull(second);
        Assert.Same(first, second);
        Assert.NotNull(other);
        Assert.NotSame(first, other);

        first.Sent();
        second.Sent();
        second.Failed();
        other.Failed();

        Assert.Equal(
            [
                "bead_notifications_sent_total{rpc_method=\"1/echo\"} 2",
                "bead_notifications_sent_total{rpc_method=\"1/echo\",error_type=\"error\"} 1",
                "bead_notifications_sent_total{rpc_method=\"1/other\"} 0",
                "bead_notifications_sent_total{rpc_method=\"1/other\",error_type=\"error\"} 1",
            ],
            registry.Exposition().Text.Split('\n').Where((line) =>
            {
                return line.StartsWith("bead_notifications_sent_total{", StringComparison.Ordinal);
            }));
    }

    // spec 16.7
    [Fact]
    public void Refuses_a_declaration_as_it_is_made_in_sentences_that_name_its_address_its_names_and_its_reason_declaring_nothing()
    {
        var registry = new MetricsRegistry(new MetricsRegistryOptions { MaximumProcedures = 2 });
        var server = registry.Give();

        string RefusalOf(Action declare)
        {
            return Assert.Throws<ArgumentException>(declare).Message;
        }

        server.DeclareResolver(Echo, false);
        server.DeclareResolver(Echo with { ProcedureId = 2, ProcedureName = "fail" }, false);

        var before = registry.Exposition().Text;

        Assert.Equal(
            "the metrics registry holds 1/1 as \"echo\", and is given \"other\": another name at its address (Parameter 'procedure')",
            RefusalOf(() =>
            {
                server.DeclareRequester(Echo with { ProcedureName = "other" });
            }));
        Assert.Equal(
            "the metrics registry holds \"echo\" at 1/1, and is given \"echo\" at 1/3: its name at another address (Parameter 'procedure')",
            RefusalOf(() =>
            {
                server.DeclareResolver(Echo with { ProcedureId = 3 }, false);
            }));
        Assert.Equal(
            "the metrics registry holds \"echo\" at 1/1, and is given \"ECHO\" at 1/3: its name at another address (Parameter 'procedure')",
            RefusalOf(() =>
            {
                server.DeclareRequester(Echo with { ProcedureId = 3, ProcedureName = "ECHO" });
            }));
        Assert.Equal(
            "the metrics registry's server families name 2 procedures at most, and 1/3 is one more: past the ceiling (Parameter 'procedure')",
            RefusalOf(() =>
            {
                server.DeclareResolver(Echo with { ProcedureId = 3, ProcedureName = "slow" }, false);
            }));

        Assert.Equal(before, registry.Exposition().Text);

        // refused, it declared nothing: its address is free for its own name, in other families
        server.DeclareRequester(Echo with { ProcedureId = 3, ProcedureName = "slow" });
        Assert.Contains(
            "bead_client_call_started_total{rpc_method=\"1/slow\"} 0",
            registry.Exposition().Text.Split('\n'));
    }

    // spec 16.7
    [Fact]
    public void Refuses_a_name_its_service_holds_at_another_address_in_another_case_declaring_nothing()
    {
        var registry = new MetricsRegistry();
        var server = registry.Give();

        server.DeclareResolver(Echo with { ProcedureName = "getHTTPStatus" }, false);

        Assert.Equal(
            "the metrics registry holds \"getHTTPStatus\" at 1/1, and is given \"getHttpStatus\" at 1/2: its name at another address (Parameter 'procedure')",
            Assert.Throws<ArgumentException>(() =>
            {
                server.DeclareRequester(Echo with { ProcedureId = 2, ProcedureName = "getHttpStatus" });
            }).Message);

        // refused, it declared nothing: the address takes another name, and another service holds
        // the name
        server.DeclareResolver(Echo with { ProcedureId = 2, ProcedureName = "fail" }, false);
        server.DeclareResolver(Echo with { ServiceId = 2, ProcedureName = "getHttpStatus" }, false);
        Assert.Equal(
            [
                "bead_server_call_started_total{rpc_method=\"1/getHTTPStatus\"} 0",
                "bead_server_call_started_total{rpc_method=\"1/fail\"} 0",
                "bead_server_call_started_total{rpc_method=\"2/getHttpStatus\"} 0",
            ],
            registry.Exposition().Text.Split('\n').Where((line) =>
            {
                return line.StartsWith("bead_server_call_started_total{rpc_method=\"", StringComparison.Ordinal) && !line.Contains("_OTHER", StringComparison.Ordinal);
            }));
    }

    // spec 16.7
    [Fact]
    public void Folds_ASCII_letters_alone_as_it_compares_names_a_name_outside_ASCII_its_own_and_takes_a_name_at_its_address_exactly()
    {
        var server = new MetricsRegistry().Give();

        void Resolve(ushort procedureId, string procedureName)
        {
            server.DeclareResolver(Echo with { ProcedureId = procedureId, ProcedureName = procedureName }, false);
        }

        Resolve(1, "caf\u00e9");
        Resolve(2, "caf\u00c9");
        Resolve(3, "key");
        Resolve(4, "\u212aey");
        server.DeclareRequester(Echo with { ProcedureName = "caf\u00e9" });

        Assert.Equal(
            "the metrics registry holds 1/1 as \"caf\u00e9\", and is given \"CAF\u00e9\": another name at its address (Parameter 'procedure')",
            Assert.Throws<ArgumentException>(() =>
            {
                server.DeclareRequester(Echo with { ProcedureName = "CAF\u00e9" });
            }).Message);
        Assert.Equal(
            "the metrics registry holds \"key\" at 1/3, and is given \"KEY\" at 1/5: its name at another address (Parameter 'procedure')",
            Assert.Throws<ArgumentException>(() =>
            {
                Resolve(5, "KEY");
            }).Message);
    }

    // spec 16.7
    [Fact]
    public void Counts_a_service_declared_at_a_second_revision_into_its_series()
    {
        var registry = new MetricsRegistry();
        var first = registry.Give();
        var second = registry.Give();
        var client = registry.Give();

        // an address the registry holds, at another revision on another router, takes its series; a
        // third revision of the service, at an address of its own, a series of its own
        var echo = first.DeclareResolver(Echo, false);
        var revised = second.DeclareResolver(Echo with { ServiceRevision = 2 }, false);
        var fail = client.DeclareRequester(Echo with { ProcedureId = 2, ProcedureName = "fail", ServiceRevision = 3 });

        Assert.Same(echo.Calls, revised.Calls);

        echo.Calls.Start();
        revised.Calls.Start();
        fail.Start();

        Assert.Equal(
            [
                "bead_client_call_started_total{rpc_method=\"1/fail\"} 1",
                "bead_server_call_started_total{rpc_method=\"1/echo\"} 2",
            ],
            registry.Exposition().Text.Split('\n').Where((line) =>
            {
                return line.Contains("_call_started_total{rpc_method=\"1/", StringComparison.Ordinal);
            }));
    }

    // debugging 8.5 and 11.2
    [Fact]
    public async Task Writes_each_series_from_one_reading_of_its_counts()
    {
        const int Threads = 4;
        const int Readings = 200;

        var registry = new MetricsRegistry();
        var calls = registry.Give().DeclareRequester(Echo);
        var failed = (CallOutcome.Failure, (Failure?)Failure.OfApplication(1));
        using var running = new CountdownEvent(Threads);
        using var read = new CancellationTokenSource();

        // * its calls counted from several threads for as long as it reads, each ending in its own
        // bucket and column, by turns
        var counting = Task.WhenAll(Enumerable.Range(0, Threads).Select((_) =>
        {
            return Task.Factory.StartNew(
                () =>
                {
                    running.Signal();

                    for (var call = 0; !read.IsCancellationRequested; call += 1)
                    {
                        calls.Start();
                        calls.End(call % 2 == 0 ? (CallOutcome.Result, null) : failed, call % 2 == 0 ? call % 1_000 : 0);
                    }
                },
                CancellationToken.None,
                TaskCreationOptions.LongRunning,
                TaskScheduler.Default);
        }));

        Assert.True(running.Wait(TimeSpan.FromSeconds(30), TestContext.Current.CancellationToken));

        for (var reading = 0; reading < Readings; reading += 1)
        {
            HoldsOneReading(registry.Exposition().Text);
        }

        await read.CancelAsync();
        await counting.WaitAsync(TimeSpan.FromSeconds(30), TestContext.Current.CancellationToken);

        // once nobody counts, every call started ended
        var (started, handled) = HoldsOneReading(registry.Exposition().Text);

        Assert.True(started > 0);
        Assert.Equal(started, handled);
    }

    // Each present histogram agrees with the handled count and has all its buckets.
    private static (long Started, long Handled) HoldsOneReading(string text)
    {
        const string Labels = "rpc_method=\"1/echo\"";

        long CountOf(string line)
        {
            return long.Parse(line[(line.LastIndexOf(' ') + 1)..], System.Globalization.CultureInfo.InvariantCulture);
        }

        var lines = text.Split('\n');
        var started = lines.Where((line) =>
        {
            return line.StartsWith($"bead_client_call_started_total{{{Labels}}}", StringComparison.Ordinal);
        }).Select(CountOf).Single();
        var handled = 0L;

        foreach (var (status, error) in new[] { ("OK", ""), ("application", ",error_type=\"application\"") })
        {
            var end = $"{Labels}{error},rpc_status_code=\"{status}\"";
            var total = CountOf(Assert.Single(lines, (line) =>
            {
                return line.StartsWith($"bead_client_call_handled_total{{{end}}}", StringComparison.Ordinal);
            }));
            var durationLabels = $"rpc_system_name=\"bead\",{end}";
            var histogram = lines.Where((line) =>
            {
                return line.StartsWith("rpc_client_call_duration_seconds_", StringComparison.Ordinal)
                    && line.Contains(durationLabels, StringComparison.Ordinal);
            }).ToList();

            handled += total;

            if (status != "OK" && total == 0)
            {
                Assert.Empty(histogram);
                continue;
            }

            Assert.Equal(21, histogram.Count);
            var buckets = histogram.Take(19).Select(CountOf).ToList();
            Assert.Equal(total, CountOf(histogram[^1]));
            Assert.Equal(total, buckets[^1]);
            Assert.Equal(buckets.Order(), buckets);
        }

        Assert.True(started >= handled, $"started {started}, below its handled counts' {handled}");

        return (started, handled);
    }

    [Fact]
    public void Counts_the_first_failure_of_a_procedure_allocating_nothing()
    {
        var registry = new MetricsRegistry();
        var router = registry.Give();
        var warm = router.DeclareResolver(Echo, false).Calls;
        var measured = router.DeclareResolver(Echo with { ProcedureId = 2, ProcedureName = "measured" }, false).Calls;
        var ending = (CallOutcome.Failure, (Failure?)Failure.OfProtocol(ProtocolCode.ProcedureFailed));

        warm.Start();
        warm.End(ending, 0);
        var before = GC.GetAllocatedBytesForCurrentThread();
        measured.Start();
        measured.End(ending, 0);
        Assert.Equal(before, GC.GetAllocatedBytesForCurrentThread());
    }

    [Fact]
    public void Writes_every_line_at_the_default_ceiling_each_of_its_1_000_procedures_ended_in_every_way()
    {
        var registry = new MetricsRegistry();
        var router = registry.Give();
        (CallOutcome Outcome, Failure? Failure)[] endings =
        [
            (CallOutcome.Result, null),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.ServiceUnknown)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.ProcedureUnknown)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.SubscriptionUnsupported)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.SessionRequired)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.AccessDenied)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.PayloadTooLarge)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.CapacityExceeded)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.CredentialUnsupported)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.ChunkInvalid)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.CreditExceeded)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.PayloadUndecodable)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.TransferStalled)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.PayloadInvalid)),
            (CallOutcome.Failure, Failure.OfProtocol(ProtocolCode.ProcedureFailed)),
            (CallOutcome.Failure, Failure.OfApplication(1)),
            (CallOutcome.Cancelled, null),
            (CallOutcome.Closed, null),
            (CallOutcome.Error, null),
        ];

        for (ushort id = 1; id <= 1_000; id++)
        {
            var name = "echo" + id.ToString(System.Globalization.CultureInfo.InvariantCulture);
            var calls = router.DeclareResolver(Echo with { ProcedureId = id, ProcedureName = name }, false).Calls;

            foreach (var ending in endings)
            {
                calls.Start();
                calls.End(ending, 0);
            }
        }

        var lines = registry.Exposition().Text.Split('\n');
        Assert.Equal(419_103, lines.Count((line) =>
        {
            return line.Length > 0 && line[0] != '#';
        }));
        Assert.Equal("rpc_server_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"_OTHER\",rpc_status_code=\"OK\"} 0", lines[^2]);
    }

    [Fact]
    public void Writes_a_lone_surrogate_in_a_name_as_U_FFFD_as_spec_7_4_writes_a_detail()
    {
        var registry = new MetricsRegistry();
        var client = registry.Give();

        client.DeclareNotification(Echo with { ProcedureName = "a\ud800b" });
        client.DeclareNotification(Echo with { ProcedureId = 2, ProcedureName = "c\udc00" });
        client.DeclareNotification(Echo with { ProcedureId = 3, ProcedureName = "😀" });

        Assert.Equal(
            [
                "bead_notifications_heard_total{rpc_method=\"1/a�b\"} 0",
                "bead_notifications_heard_total{rpc_method=\"1/c�\"} 0",
                "bead_notifications_heard_total{rpc_method=\"1/😀\"} 0",
            ],
            registry.Exposition().Text.Split('\n').Where((line) =>
            {
                return line.StartsWith("bead_notifications_heard_total{", StringComparison.Ordinal);
            }));
    }

    [Fact]
    public void Refuses_a_ceiling_that_is_not_a_whole_number_above_0_and_names_1000_procedures_by_default()
    {
        Assert.Equal(1_000, new MetricsRegistryOptions().MaximumProcedures);

        foreach (var maximumProcedures in new[] { 0, -1 })
        {
            Assert.Equal(
                $"MaximumProcedures is a whole number from 1 to 2147483647, not {maximumProcedures}",
                Assert.Throws<ArgumentException>(() =>
                {
                    return new MetricsRegistry(new MetricsRegistryOptions { MaximumProcedures = maximumProcedures });
                }).Message);
        }

        Assert.Equal(new MetricsExposition("text/plain; version=0.0.4; charset=utf-8", ""), new MetricsRegistry().Exposition());
        Assert.Equal(new MetricsExposition("text/plain; version=0.0.4; charset=utf-8", ""), new MetricsRegistry(new MetricsRegistryOptions { MaximumProcedures = int.MaxValue }).Exposition());
    }

    // spec 16.7
    [Fact]
    public void A_router_refuses_a_resolver_its_registry_refuses_registering_nothing_and_a_manager_a_requester_as_it_is_made_its_names_folded()
    {
        var registry = new MetricsRegistry();

        using var server = ServerOf(registry);

        var services = new ServiceManager(server);
        var dependencies = new RequestResolverDependencies<string, string> { Serializer = new Texts() };

        services.GetRequestResolver(Echo, dependencies)((_, response) =>
        {
            return response.Answer("echo");
        });

        // the same procedure under its name, at another address, its case another: one name (spec 16.6)
        var renamed = Assert.Throws<ArgumentException>(() =>
        {
            services.GetRequestResolver(Echo with { ProcedureId = 2, ProcedureName = "eCHO" }, dependencies)((_, response) =>
            {
                return response.Answer("again");
            });
        });

        Assert.Contains("its name at another address", renamed.Message, StringComparison.Ordinal);

        // registered nothing: its address is free, for its own name
        services.GetRequestResolver(Echo with { ProcedureId = 2, ProcedureName = "twice" }, dependencies)((_, response) =>
        {
            return response.Answer("twice");
        });
        Assert.Contains(
            "another name at its address",
            Assert.Throws<ArgumentException>(() =>
            {
                return services.GetCommand(Echo with { ProcedureName = "clock" }, new RequestDependencies<string, string> { Serializer = new Texts() });
            }).Message,
            StringComparison.Ordinal);
    }

    // a server's transport whose connections never open
    private sealed class Unconnected : IRouterServerTransport
    {
        // its router paused and resumed it, which hands what it hands all the same: no test of
        // this one's reaches a bound
        public void Pause(string connectionHandle)
        {
        }

        public void Resume(string connectionHandle)
        {
        }

        public TimeProvider Clock
        {
            get
            {
                return TimeProvider.System;
            }
        }

        public event Action<string>? Connection
        {
            add
            {
            }

            remove
            {
            }
        }

        public event Action<TransportMessage, string>? Message
        {
            add
            {
            }

            remove
            {
            }
        }

        public event Action<bool, string>? Close
        {
            add
            {
            }

            remove
            {
            }
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            return Task.CompletedTask;
        }
    }

    // text, in UTF-8, either way
    private sealed class Texts : IRequestSerializerServer<string, string>, IRequestSerializerClient<string, string>
    {
        public string Decode(ReadOnlyMemory<byte> request)
        {
            return System.Text.Encoding.UTF8.GetString(request.Span);
        }

        public ReadOnlyMemory<byte> Encode(string response)
        {
            return System.Text.Encoding.UTF8.GetBytes(response);
        }
    }
}
