namespace Bead.Tests;

/// <summary>
/// <see cref="RouterServer"/> given a registry: what it counts at its gates that no conversation of
/// <c>spec/metrics.json</c> reaches — a notification it cannot hand over, a call it ends with no
/// answer, an admission that fails, a subscription its connection cannot carry back, and the
/// subscriptions a close or its disposal drop.
/// </summary>
public sealed partial class RouterServerTests
{
    // helpers

    // what a registry counted of a procedure of service 2, its method and system labels left out
    private static List<string> CountedOf((MetricsRegistry Registry, string Procedure) counted)
    {
        var labels = $"rpc_method=\"2/{counted.Procedure}\"";

        return [.. MetricsTests.CountsOf(counted.Registry).Where((line) =>
        {
            return line.Contains(labels, StringComparison.Ordinal);
        }).Select((line) =>
        {
            return line.Replace("rpc_system_name=\"bead\",", "", StringComparison.Ordinal).Replace($"{labels},", "", StringComparison.Ordinal).Replace(labels, "", StringComparison.Ordinal);
        })];
    }

    // what a registry counted of the subscriptions to news it dropped, its labels left out
    private static List<string> DroppedOf(MetricsRegistry registry)
    {
        return [.. CountedOf((registry, "news")).Where((line) =>
        {
            return line.StartsWith("bead_server_subscriptions_dropped_total", StringComparison.Ordinal);
        }).Select((line) =>
        {
            return line.Replace("{}", "", StringComparison.Ordinal);
        })];
    }

    // echo served on the first connection through `dependencies`, a request delivered to it: what
    // it sent, what it reported and what the registry counted of it
    private async Task<(List<string> Sent, List<string> Reported, List<string> Counted)> CountedThrough(RequestResolverDependencies<string, string> dependencies)
    {
        var registry = new MetricsRegistry();
        var reached = new List<string>();

        Start(new RouterServerOptions { MetricsRegistry = registry });
        _transport.Open(First);
        Services.GetRequestResolver(Echo, dependencies)((request, response) =>
        {
            reached.Add(request.Payload);

            return response.Answer(request.Payload);
        });

        Deliver(First, RequestOf(1, Echo, "x"));
        await Settle();

        Assert.Empty(reached);

        return (SentSince(), Reported(), CountedOf((registry, "echo")));
    }

    // a request's call counted once, a failure under PROCEDURE_FAILED, never as its codec's refusal
    // nor as an error
    private static void AssertCountedProcedureFailed(List<string> counted)
    {
        Assert.Equal(
            [
                "bead_server_call_handled_total{error_type=\"PROCEDURE_FAILED\",rpc_status_code=\"PROCEDURE_FAILED\"} 1",
                "bead_server_call_started_total{} 1",
                "rpc_server_call_duration_seconds_count{error_type=\"PROCEDURE_FAILED\",rpc_status_code=\"PROCEDURE_FAILED\"} 1",
            ],
            counted);
    }

    // definition

    // debugging 9.2
    [Fact]
    public async Task Counts_a_notification_it_cannot_hand_to_its_transport_as_failed_and_one_its_transport_refuses_once_it_has_it_as_sent()
    {
        var registry = new MetricsRegistry();

        Start(new RouterServerOptions { Limits = RouterLimits.Default with { MaximumPayloadBytes = 64 }, MetricsRegistry = registry });
        _transport.Open(First);

        var news = NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });

        Deliver(First, SubscribingOf(1));
        await Settle();

        // whole; past the payload a router's envelope carries; refused by its transport once handed
        await news.Notify("small").WaitAsync(Patience, Cancelled);
        await news.Notify(new string('x', 100)).WaitAsync(Patience, Cancelled);
        _transport.SendErrors[First] = new IOException("refused");
        await news.Notify("late").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["PayloadTooLarge first", "refused first"], Reported());
        Assert.Equal(
            [
                "bead_notifications_sent_total{} 2",
                "bead_notifications_sent_total{error_type=\"error\"} 1",
            ],
            CountedOf((registry, "news")).Where((line) =>
            {
                return line.StartsWith("bead_notifications_", StringComparison.Ordinal);
            }));
    }

    // spec 17.2.6
    [Fact]
    public async Task Counts_a_notification_whose_value_does_not_write_as_failed_for_each_subscription_it_was_for_sends_it_to_none_reports_why_once_and_fails_no_caller()
    {
        var registry = new MetricsRegistry();
        var told = new List<(Exception? Error, DebugDirection Direction)>();

        Start(new RouterServerOptions { MetricsRegistry = registry });
        Services.Debug += (error, step) =>
        {
            told.Add((error, step.Direction));
        };
        _transport.Open(First);
        _transport.Open(Second);

        var news = NotifierOf(async (_, response) =>
        {
            await response.RegisterNotification();
            await response.Answer("ok");
        });

        Deliver(First, SubscribingOf(1));
        Deliver(Second, SubscribingOf(1));
        await Settle();
        told.Clear();
        _transport.Sent.Clear();

        // a surrogate alone, which the text codec refuses: sent to none, settled all the same
        await news.Notify("a\ud800b").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Empty(_transport.Sent);
        Assert.Equal(["a surrogate alone no connection"], Reported());
        Assert.Equal(
            [
                "bead_notifications_sent_total{error_type=\"error\"} 2",
            ],
            CountedOf((registry, "news")).Where((line) =>
            {
                return line.StartsWith("bead_notifications_", StringComparison.Ordinal);
            }));

        // told as a notification sent, then as its failure to go at that start (spec/debugging.md 4.2)
        Assert.Equal<(bool, DebugDirection)>(
            [(false, DebugDirection.Tx), (true, DebugDirection.Tx)],
            told.Select((step) =>
            {
                return (step.Error is FormatException, step.Direction);
            }));
    }

    // debugging 9.4.6
    [Fact]
    public async Task Counts_a_call_whose_admission_fails_PROCEDURE_FAILED_and_one_whose_subscription_its_connection_cannot_carry_back_SUBSCRIPTION_UNSUPPORTED()
    {
        var registry = new MetricsRegistry();

        Start(new RouterServerOptions { MetricsRegistry = registry });
        _transport.OneWay.Add(Second);
        _transport.Open(First);
        _transport.Open(Second);
        NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });
        Services.GetRequestResolver(
            Echo,
            new RequestResolverDependencies<string, string>
            {
                Serializer = Text,
                BeforeRequest = new BeforeRequest((_) =>
                {
                    throw new InvalidOperationException("this admission fails, on purpose");
                }),
            })((_, response) =>
            {
                return response.Answer("never");
            });

        Deliver(First, RequestOf(1, Echo));
        Deliver(Second, SubscribingOf(1));
        await Settle();

        Assert.Equal(["first failure 1 ProcedureFailed", "second failure 1 SubscriptionUnsupported"], SentSince());
        Assert.Equal(["this admission fails, on purpose first"], Reported());
        Assert.Contains(
            "bead_server_call_handled_total{error_type=\"PROCEDURE_FAILED\",rpc_status_code=\"PROCEDURE_FAILED\"} 1",
            CountedOf((registry, "echo")));
        Assert.Contains(
            "bead_server_call_handled_total{rpc_status_code=\"SUBSCRIPTION_UNSUPPORTED\"} 1",
            CountedOf((registry, "news")));

        // a subscription refused in its own answer is its call's failure: none dropped
        Assert.DoesNotContain(CountedOf((registry, "news")), (line) =>
        {
            return line.StartsWith("bead_server_subscriptions_dropped_total", StringComparison.Ordinal);
        });
    }

    // debugging 9.4.14, spec 9.0, 17.2
    [Fact]
    public async Task Counts_a_request_whose_codec_throws_other_than_its_refusal_as_failure_PROCEDURE_FAILED()
    {
        var (sent, reported, counted) = await CountedThrough(new RequestResolverDependencies<string, string> { Serializer = new Unreadable() });

        Assert.Equal(["first failure 1 ProcedureFailed"], sent);
        Assert.Equal(["this codec breaks as it reads, on purpose first"], reported);
        AssertCountedProcedureFailed(counted);
    }

    // debugging 9.4.14, spec 18.2
    [Fact]
    public async Task Counts_a_request_whose_rule_fails_to_judge_as_failure_PROCEDURE_FAILED()
    {
        var (sent, reported, counted) = await CountedThrough(new RequestResolverDependencies<string, string>
        {
            Serializer = Text,
            Validate = (_, _) =>
            {
                throw new InvalidOperationException("this rule fails to judge, on purpose");
            },
        });

        Assert.Equal(["first failure 1 ProcedureFailed"], sent);
        Assert.Equal(["this rule fails to judge, on purpose first"], reported);
        AssertCountedProcedureFailed(counted);
    }

    // debugging 9.7: whatever it presents, which its transport carries nowhere
    [Theory]
    [InlineData(CredentialScheme.None)]
    [InlineData(CredentialScheme.Opaque)]
    [InlineData(CredentialScheme.Jwt)]
    [InlineData(CredentialScheme.Elsewhere)]
    public async Task Counts_a_command_to_a_connection_not_open_as_started_and_closed_in_the_turn_it_started(CredentialScheme scheme)
    {
        var registry = new MetricsRegistry();

        Start(new RouterServerOptions { MetricsRegistry = registry });
        _transport.Uncarrying.Add(Second);
        _transport.InTheClear.Add(Second);

        var command = CommandOf(Second);

        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return Router.Request(BytesOf("x"), command with
            {
                Options = command.Options with { Credential = PresentedAs(scheme) },
                Series = Router.DeclareRequester(Echo),
            }).WaitAsync(Patience, Cancelled);
        });
        Assert.Equal(
            [
                "bead_client_call_handled_total{error_type=\"closed\",rpc_status_code=\"closed\"} 1",
                "bead_client_call_started_total{} 1",
                "rpc_client_call_duration_seconds_count{error_type=\"closed\",rpc_status_code=\"closed\"} 1",
            ],
            CountedOf((registry, "echo")));
    }

    // spec 9.1; debugging 9.6: what comes first ends the command, though the dispose lets go of it in
    // a later turn
    [Fact]
    public async Task Counts_a_command_whose_signal_ends_after_the_dispose_as_closed_failed_as_disposed_and_one_whose_signal_ended_before_it_as_cancelled()
    {
        foreach (var isSignalFirst in new[] { true, false })
        {
            var registry = new MetricsRegistry();
            var transport = new ScriptedTransport { Clock = _time };

            using var router = new RouterServer(transport, new RouterServerOptions { MetricsRegistry = registry });
            using var ending = new CancellationTokenSource();

            transport.Open(First);

            var command = CommandOf(First);
            var waiting = router.Request(BytesOf("x"), command with
            {
                Options = command.Options with { CancellationToken = ending.Token },
                Series = router.DeclareRequester(Echo),
            });

            // its request gone, once the router's loop is behind it
            await router.Gauges().WaitAsync(Patience, Cancelled);

            // held, so both come before the dispose's own turn
            using var gate = new ManualResetEventSlim();
            router.Post(() =>
            {
                gate.Wait(Patience, Cancelled);
            });

            if (isSignalFirst)
            {
                await ending.CancelAsync();
                router.Dispose();
                gate.Set();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                {
                    return waiting.WaitAsync(Patience, Cancelled);
                });
            }
            else
            {
                router.Dispose();
                await ending.CancelAsync();
                gate.Set();
                Assert.Equal("the router was disposed before the answer", (await Assert.ThrowsAsync<DisconnectException>(() =>
                {
                    return waiting.WaitAsync(Patience, Cancelled);
                })).Message);
            }

            var status = isSignalFirst ? "cancelled" : "closed";
            Assert.Equal(
                [
                    $"bead_client_call_handled_total{{error_type=\"{status}\",rpc_status_code=\"{status}\"}} 1",
                    "bead_client_call_started_total{} 1",
                    $"rpc_client_call_duration_seconds_count{{error_type=\"{status}\",rpc_status_code=\"{status}\"}} 1",
                ],
                CountedOf((registry, "echo")));

            // its peer told, as of any call cancelled (spec 10.1)
            Assert.Equal(isSignalFirst ? [EnvelopeKind.Request, EnvelopeKind.Cancel] : [EnvelopeKind.Request], transport.Sent.Select((sent) =>
            {
                return sent.Envelope.Kind;
            }));
        }
    }

    [Fact]
    public async Task Answers_a_call_whose_handler_fails_before_it_answers_PROCEDURE_FAILED_and_counts_it_so()
    {
        var registry = new MetricsRegistry();

        Start(new RouterServerOptions { MetricsRegistry = registry });
        _transport.Open(First);
        Router.RegisterResolver(new Breaking(Other));

        Deliver(First, RequestOf(1, Other));
        await Settle();

        Assert.Equal(["first failure 1 ProcedureFailed"], SentSince());
        Assert.Equal(["this handler breaks, on purpose first"], Reported());
        Assert.Equal(
            [
                "bead_server_call_handled_total{error_type=\"PROCEDURE_FAILED\",rpc_status_code=\"PROCEDURE_FAILED\"} 1",
                "bead_server_call_started_total{} 1",
                "rpc_server_call_duration_seconds_count{error_type=\"PROCEDURE_FAILED\",rpc_status_code=\"PROCEDURE_FAILED\"} 1",
            ],
            CountedOf((registry, "other")));
    }

    // debugging 2.1
    [Fact]
    public async Task Sends_the_same_bytes_for_an_answer_and_a_notification_whether_they_are_traced_filtered_and_counted_or_nobody_listens()
    {
        var registry = new MetricsRegistry();
        var told = new List<string>();
        var errors = new List<Exception>();

        // a request answered, a subscription opened and a notification to it, played on a router of
        // its own, traced, filtered and counted when given a registry: the bytes it handed its
        // transport, read by the client's end
        async Task<List<string>> Played(MetricsRegistry? counting)
        {
            var scheduler = new SerialScheduler();
            var transport = new ScriptedTransport { Clock = _time, Later = scheduler.Post };
            var peer = new ClientEnd(transport);
            var handed = new List<string>();

            transport.Peer = peer;
            peer.Message += (message) =>
            {
                handed.Add(Convert.ToHexString(message.Bytes.Span));
            };

            using var router = new RouterServer(
                transport,
                new RouterServerOptions { MetricsRegistry = counting, ResolverScheduler = scheduler, Scheduler = scheduler });
            var services = new ServiceManager(router);

            router.Error += (reason, _) =>
            {
                errors.Add(reason);
            };

            // * a filter that keeps every event, over a listener that reads each one, on the router
            // and on its service manager
            if (counting is not null)
            {
                router.Debug += DebugFilters.FilterEnvelopeDebug(
                    (direction, _) =>
                    {
                        told.Add($"router {direction}");
                    },
                    new DebugFilter());
                services.Debug += DebugFilters.FilterDebug(
                    (_, step) =>
                    {
                        told.Add($"services {step.Direction}");
                    },
                    new DebugFilter());
            }

            services.GetRequestResolver(Echo, new RequestResolverDependencies<string, string> { Serializer = Text })((request, response) =>
            {
                return response.Answer(request.Payload);
            });

            var news = services.GetNotificationResolver(News, new NotificationResolverDependencies<string, string, string> { Serializer = Text })((_, response) =>
            {
                return response.Answer("ok");
            });

            transport.Open(First);
            transport.Deliver(First, EnvelopeCodec.WriteEnvelope(RequestOf(1, Echo, "hi")));
            transport.Deliver(First, EnvelopeCodec.WriteEnvelope(SubscribingOf(3)));

            for (var round = 0; round < 3; round += 1)
            {
                await scheduler.WhenIdle().WaitAsync(Patience, Cancelled);
            }

            await news.Notify("news").WaitAsync(Patience, Cancelled);

            for (var round = 0; round < 3; round += 1)
            {
                await scheduler.WhenIdle().WaitAsync(Patience, Cancelled);
            }

            return handed;
        }

        var sent = await Played(null);
        var tracedSent = await Played(registry);

        Assert.Equal(3, sent.Count);
        Assert.Equal(sent, tracedSent);
        Assert.Equal(["router Rx", "router Tx"], told.Where((line) =>
        {
            return line.StartsWith("router", StringComparison.Ordinal);
        }).Distinct().Order(StringComparer.Ordinal));
        Assert.Contains(told, (line) =>
        {
            return line.StartsWith("services", StringComparison.Ordinal);
        });
        Assert.Contains("bead_server_call_started_total{} 1", CountedOf((registry, "echo")));
        Assert.Contains("bead_notifications_sent_total{} 1", CountedOf((registry, "news")));
        Assert.Empty(errors);
    }

    // debugging 2.2 and 2.3
    [Fact]
    public async Task A_debug_listener_that_throws_on_an_envelope_is_reported_with_its_connection_and_the_envelope_and_its_call_go_on_every_listener_told()
    {
        var failure = new InvalidOperationException("listener bug");
        var told = new List<DebugDirection>();

        Start();
        _transport.Open(First);
        EchoOf((request, response) =>
        {
            return response.Answer(request.Payload);
        });
        Router.Debug += (_, _) =>
        {
            throw failure;
        };
        Router.Debug += (direction, _) =>
        {
            told.Add(direction);
        };

        Deliver(First, RequestOf(1, Echo, "hi"));
        await Settle();

        Assert.Equal(["first result 1 hi"], SentSince());
        Assert.Equal([DebugDirection.Rx, DebugDirection.Tx], told);
        Assert.Equal([(failure, First), (failure, First)], _errors.Select((error) =>
        {
            return ((Exception)error.Reason, error.ConnectionHandle);
        }));
    }

    // spec 15.1; debugging 2.2
    [Fact]
    public async Task Drops_what_an_error_listener_throws_the_next_error_listener_told_and_the_call_goes_on()
    {
        var failure = new InvalidOperationException("listener bug");
        var heard = new List<(Exception Reason, string? ConnectionHandle)>();
        var isThrown = false;

        Start();
        _transport.Open(First);
        EchoOf((request, response) =>
        {
            return response.Answer(request.Payload);
        });

        // a debug listener that throws on its first envelope alone
        Router.Debug += (_, _) =>
        {
            if (!isThrown)
            {
                isThrown = true;

                throw failure;
            }
        };
        Router.Error += (_, _) =>
        {
            throw new InvalidOperationException("an error listener that throws");
        };
        Router.Error += (reason, connectionHandle) =>
        {
            heard.Add((reason, connectionHandle));
        };

        Deliver(First, RequestOf(1, Echo, "hi"));
        await Settle();

        // * the debug listener's throw told the next error listener, with its connection, and the
        // throw of the one before it dropped: the call answered with its result
        Assert.Equal(["first result 1 hi"], SentSince());
        Assert.Equal([(failure, First)], heard);
    }

    [Fact]
    public async Task Drops_each_subscription_a_close_or_its_disposal_ends_as_closed_and_none_its_client_cancels()
    {
        var registry = new MetricsRegistry();

        Start(new RouterServerOptions { MetricsRegistry = registry });
        _transport.Open(First);
        _transport.Open(Second);
        _transport.Open(Third);
        NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });

        Deliver(First, SubscribingOf(1));
        Deliver(Second, SubscribingOf(1));
        Deliver(Third, SubscribingOf(1));
        await Settle();

        // a cancel ends a subscription its client asked to end: no drop
        Deliver(Third, CancelOf(1));
        await Settle();
        Assert.Empty(DroppedOf(registry));

        _transport.Closed(First);
        await Settle();
        Assert.Equal(["bead_server_subscriptions_dropped_total{rpc_status_code=\"closed\"} 1"], DroppedOf(registry));

        Router.Dispose();
        await Settle();
        Assert.Equal(["bead_server_subscriptions_dropped_total{rpc_status_code=\"closed\"} 2"], DroppedOf(registry));
    }

    [Fact]
    public async Task Counts_a_subscription_its_application_drops_under_the_code_of_the_failure_that_ends_it_whatever_its_code()
    {
        var registry = new MetricsRegistry();

        Start(new RouterServerOptions { MetricsRegistry = registry });
        _transport.Open(First);
        _transport.Open(Second);
        _transport.Open(Third);
        NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });

        Deliver(First, SubscribingOf(1));
        Deliver(Second, SubscribingOf(1));
        Deliver(Third, SubscribingOf(1));
        await Settle();
        _transport.Sent.Clear();

        // a protocol code section 8 names, a procedure's own, and a protocol code it names none of
        await Router.DropSubscriptions(First, Failure.OfProtocol(ProtocolCode.AccessDenied)).WaitAsync(Patience, Cancelled);
        await Router.DropSubscriptions(Second, Failure.OfApplication(9)).WaitAsync(Patience, Cancelled);
        await Router.DropSubscriptions(Third, Failure.OfProtocol((ProtocolCode)99)).WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["first failure 1 AccessDenied", "second failure 1 9", "third failure 1 99"], SentSince());

        // nothing under none, and every code a series, made at 0 as its procedure was declared
        Assert.Equal(
            [
                "bead_server_subscriptions_dropped_total{rpc_status_code=\"ACCESS_DENIED\"} 1",
                "bead_server_subscriptions_dropped_total{rpc_status_code=\"application\"} 1",
                "bead_server_subscriptions_dropped_total{rpc_status_code=\"_OTHER\"} 1",
            ],
            CountedOf((registry, "news")).Where((line) =>
            {
                return line.StartsWith("bead_server_subscriptions_dropped_total", StringComparison.Ordinal);
            }));
        Assert.Equal(26, registry.Exposition().Text.Split('\n').Count((line) =>
        {
            return line.StartsWith("bead_server_subscriptions_dropped_total{rpc_method=\"2/news\"", StringComparison.Ordinal);
        }));
    }

    // a resolver of its own whose handler fails before it answers, and answers nothing
    private sealed class Breaking(Procedure procedure) : IRequestResolver
    {
        public Procedure Procedure
        {
            get
            {
                return procedure;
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
            return Task.FromException(new InvalidOperationException("this handler breaks, on purpose"));
        }
    }

    // a codec of text that throws as it reads, as an application's might: its throw other than its
    // refusal, the FormatException
    private sealed class Unreadable : IRequestSerializerServer<string, string>
    {
        public string Decode(ReadOnlyMemory<byte> request)
        {
            throw new InvalidOperationException("this codec breaks as it reads, on purpose");
        }

        public ReadOnlyMemory<byte> Encode(string response)
        {
            return BytesOf(response);
        }
    }
}
