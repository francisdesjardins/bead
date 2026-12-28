using System.Threading.Channels;

namespace Bead.Tests;

/// <summary>
/// <see cref="ServiceServer{TService}.Offer"/>, whole or not at all: what one its server refuses
/// leaves on that server and in its registry, what its service takes after it, and what is given
/// while it is under way; the twins of the TypeScript side's <c>service/__tests__/server.test.ts</c>,
/// but what two threads do at once, which no TypeScript router meets.
/// </summary>
public sealed class ServiceOfferTests
{
    // constants

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    private static RequestProcedure<MeetingProcedures, string, string, NoFailure> At(int id, string? name = null)
    {
        return MeetingProcedures.Request(new ProcedureAddress(9, (ushort)id), name ?? $"p{id}");
    }

    private static Task Answered(RequestProps<string> request, IServiceResponse<string, NoFailure> response)
    {
        return response.Answer(request.Payload);
    }

    // one a call in a session is admitted to, so that its registration reads its server's admission
    private static RequestProcedure<MeetingProcedures, string, string, NoFailure> InSession(int id, string name)
    {
        return new RequestProcedure<MeetingProcedures, string, string, NoFailure>(
            At(id, name).Procedure,
            new ProcedureBindings<string, string> { Admission = AdmissionRule.Session, Request = PayloadCodecs.Text, Result = PayloadCodecs.Text });
    }

    // the server side of `answered`, each given its resolver, and of `others`, which are not
    private static ServiceServer<MeetingProcedures> ServiceOf(
        IReadOnlyList<RequestProcedure<MeetingProcedures, string, string, NoFailure>> answered,
        params IReadOnlyList<IServiceProcedure<MeetingProcedures>> others)
    {
        var service = new ServiceServer<MeetingProcedures>([.. answered, .. others]);

        foreach (var procedure in answered)
        {
            service.On(procedure, Answered);
        }

        return service;
    }

    // why an offer is refused, or nothing for one taken
    private static string? RefusalOf(ServiceServer<MeetingProcedures> service, IBeadServer server)
    {
        try
        {
            service.Offer(server);

            return null;
        }
        catch (ArgumentException refused)
        {
            return refused.Message;
        }
    }

    // whether the server holds a resolver of a procedure, which one given by hand is refused for
    private static bool IsHeld(IBeadServer server, RequestProcedure<MeetingProcedures, string, string, NoFailure> procedure)
    {
        try
        {
            ServiceOf([procedure]).Offer(server);

            return false;
        }
        catch (ArgumentException)
        {
            return true;
        }
    }

    // the code a call fails with, or none for one answered
    private static async Task<ProtocolCode?> CodeOf(ServiceLink link, RequestProcedure<MeetingProcedures, string, string, NoFailure> procedure)
    {
        try
        {
            var answered = await new ServiceClient<MeetingProcedures>([procedure], link.Client).RequesterOf(procedure)("asked").WaitAsync(Patience, Cancelled);

            Assert.Equal("asked", answered);

            return null;
        }
        catch (FailureException failure)
        {
            return (ProtocolCode)failure.Code;
        }
    }

    // what a thread of its own gives, so that two of them run at once
    private static Task<T> OnThread<T>(Func<T> run)
    {
        return Task.Factory.StartNew(run, Cancelled, TaskCreationOptions.LongRunning, TaskScheduler.Default);
    }

    // a server that calls `asked` as its session's admission is asked for, once: the application's
    // code, which an offer runs
    private sealed class AskedServer(IBeadServer server, Action asked) : IBeadServer
    {
        private Action? _asked = asked;

        // whether it gives no admission of a session, as one written without nullable types may
        public bool GivesNone { get; init; }

        public IServerTransport Transport
        {
            get
            {
                return server.Transport;
            }
        }

        public RouterServer Router
        {
            get
            {
                return server.Router;
            }
        }

        public IServiceManagerServer Services
        {
            get
            {
                return server.Services;
            }
        }

        public BeforeRequest RequireSession
        {
            get
            {
                Interlocked.Exchange(ref _asked, null)?.Invoke();

                return GivesNone ? null! : server.RequireSession;
            }
        }

        public BeforeRequest RequireCredential
        {
            get
            {
                return server.RequireCredential;
            }
        }

        public BeforeRequest ShareLegBSession
        {
            get
            {
                return server.ShareLegBSession;
            }
        }

        public Task<ServerGauges> Gauges()
        {
            return server.Gauges();
        }

        public Task<Health> Health()
        {
            return server.Health();
        }

        public ValueTask DisposeAsync()
        {
            return server.DisposeAsync();
        }
    }

    // tests

    [Fact]
    public async Task An_offer_its_server_refuses_registers_nothing_of_its_service_and_leaves_its_registry_as_it_was()
    {
        var registry = new MetricsRegistry();
        await using var link = await ServiceLink.Open(registry);
        var (first, second, third) = (At(1, "first"), At(2, "second"), At(3, "third"));
        var ask = MeetingProcedures.Command(new ProcedureAddress(9, 9), "ask");
        var service = ServiceOf([first, second, third], ask);

        ServiceOf([second]).Offer(link.Server);

        var before = registry.Exposition().Text;

        Assert.StartsWith("second is already a registered resolver", RefusalOf(service, link.Server), StringComparison.Ordinal);
        Assert.Equal(before, registry.Exposition().Text);

        // * its command is none that was made
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return service.CommandOf(ask, ServiceLink.Handle)("now", null);
        });

        Assert.False(IsHeld(link.Server, first));
        Assert.True(IsHeld(link.Server, second));
        Assert.False(IsHeld(link.Server, third));
    }

    [Fact]
    public async Task An_offer_its_registry_refuses_keeps_none_of_its_names_nor_its_places_under_the_ceiling()
    {
        var registry = new MetricsRegistry(new MetricsRegistryOptions { MaximumProcedures = 3 });
        await using var link = await ServiceLink.Open(registry);
        await using var other = await ServiceLink.Open(registry);

        ServiceOf([At(6, "getHTTPStatus")]).Offer(link.Server);

        var before = registry.Exposition().Text;

        // the name another service holds, after one of the offer's own
        Assert.StartsWith(
            "the metrics registry holds \"getHTTPStatus\" at 9/6, and is given \"getHttpStatus\" at 9/2: its name at another address",
            RefusalOf(ServiceOf([At(1, "first"), At(2, "getHttpStatus")]), link.Server),
            StringComparison.Ordinal);
        Assert.Equal(before, registry.Exposition().Text);

        Assert.StartsWith(
            "the metrics registry's server families name 3 procedures at most, and 9/3 is one more: past the ceiling",
            RefusalOf(ServiceOf([At(1, "first"), At(2, "second"), At(3, "third")]), link.Server),
            StringComparison.Ordinal);
        Assert.Equal(before, registry.Exposition().Text);

        // the names and the places both refused offers asked for are there to take
        Assert.Null(RefusalOf(ServiceOf([At(4, "first"), At(5, "third")]), other.Server));
    }

    [Fact]
    public async Task A_service_whose_offer_was_refused_takes_no_other_resolver_and_is_offered_no_more()
    {
        await using var link = await ServiceLink.Open();
        await using var other = await ServiceLink.Open();
        var (first, late) = (At(1, "first"), At(2, "late"));
        var service = ServiceOf([first], late);

        ServiceOf([first]).Offer(link.Server);
        Assert.StartsWith("first is already a registered resolver", RefusalOf(service, link.Server), StringComparison.Ordinal);

        foreach (var procedure in new[] { late, first })
        {
            var refused = Assert.Throws<InvalidOperationException>(() =>
            {
                service.On(procedure, Answered);
            });

            Assert.Equal($"{procedure.Procedure.ProcedureName} is given to a service whose offer was refused", refused.Message);
        }

        foreach (var server in new[] { link.Server, other.Server })
        {
            var refused = Assert.Throws<InvalidOperationException>(() =>
            {
                service.Offer(server);
            });

            Assert.Equal("a service is offered on one server, once", refused.Message);
        }

        Assert.Equal(ProtocolCode.ProcedureUnknown, await CodeOf(link, late));
        Assert.Equal(ProtocolCode.ServiceUnknown, await CodeOf(other, first));
    }

    [Fact]
    public async Task Of_two_offers_at_once_that_share_an_address_one_is_registered_whole_and_the_other_not_at_all()
    {
        const int Own = 40;

        for (var round = 0; round < 50; round += 1)
        {
            await using var link = await ServiceLink.Open();
            using var starting = new Barrier(2);
            Task<(string? Refused, RequestProcedure<MeetingProcedures, string, string, NoFailure>[] Own)> OfferFrom(int from)
            {
                return OnThread(() =>
                {
                    RequestProcedure<MeetingProcedures, string, string, NoFailure>[] own = [.. Enumerable.Range(from, Own).Select((id) =>
                    {
                        return At(id);
                    })];
                    var service = ServiceOf([.. own, At(999)]);

                    starting.SignalAndWait(Cancelled);

                    return (Refused: RefusalOf(service, link.Server), Own: own);
                });
            }

            var taken = 0;

            foreach (var (refused, own) in await Task.WhenAll(OfferFrom(1), OfferFrom(101)))
            {
                var held = own.Count((procedure) =>
                {
                    return IsHeld(link.Server, procedure);
                });

                if (refused is null)
                {
                    taken += 1;
                    Assert.Equal(Own, held);
                }
                else
                {
                    Assert.StartsWith("p999 is already a registered resolver", refused, StringComparison.Ordinal);
                    Assert.Equal(0, held);
                }
            }

            Assert.Equal(1, taken);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_resolver_given_as_its_service_is_being_offered_joins_the_offer(bool isRefused)
    {
        await using var link = await ServiceLink.Open();
        var first = InSession(1, "first");
        var (late, taken) = (At(2, "late"), At(3, "taken"));
        var service = ServiceOf([first], late, taken);

        if (isRefused)
        {
            ServiceOf([taken]).Offer(link.Server);
            service.On(taken, Answered);
        }

        var isGiven = false;
        await using var asked = new AskedServer(link.Server, () =>
        {
            service.On(late, Answered);
            isGiven = true;
        });

        Assert.Equal(isRefused, RefusalOf(service, asked) is not null);
        Assert.True(isGiven);
        Assert.Equal(isRefused ? ProtocolCode.ProcedureUnknown : null, await CodeOf(link, late));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task An_offer_made_as_another_is_under_way_stands_whatever_the_other_s_end(bool isRefused)
    {
        var registry = new MetricsRegistry();
        await using var link = await ServiceLink.Open(registry);
        await using var elsewhere = await ServiceLink.Open(registry);
        var (first, after) = (InSession(1, "first"), At(2, "after"));
        var (mine, other) = (At(3, "mine"), At(4, "other"));
        var service = ServiceOf([first, after]);

        if (isRefused)
        {
            ServiceOf([after]).Offer(link.Server);
        }

        await using var asked = new AskedServer(link.Server, () =>
        {
            ServiceOf([mine]).Offer(link.Server);
            ServiceOf([other]).Offer(elsewhere.Server);
        });

        Assert.Equal(isRefused, RefusalOf(service, asked) is not null);
        Assert.Null(await CodeOf(link, mine));
        Assert.Null(await CodeOf(elsewhere, other));
        Assert.Equal(isRefused ? ProtocolCode.ProcedureUnknown : ProtocolCode.SessionRequired, await CodeOf(link, first));

        // counted, on either server
        foreach (var name in new[] { "9/mine", "9/other" })
        {
            Assert.Contains($"bead_server_call_started_total{{rpc_method=\"{name}\"}} 1", registry.Exposition().Text, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task A_resolver_another_thread_gives_as_its_service_is_being_offered_joins_the_offer_which_may_wait_for_it()
    {
        await using var link = await ServiceLink.Open();
        var (first, late) = (InSession(1, "first"), At(2, "late"));
        var service = ServiceOf([first], late);
        var isGiven = false;
        await using var asked = new AskedServer(link.Server, () =>
        {
            isGiven = OnThread(() =>
            {
                service.On(late, Answered);

                return true;
            }).Wait(Patience, Cancelled);
        });

        service.Offer(asked);

        Assert.True(isGiven);
        Assert.Null(await CodeOf(link, late));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_router_written_by_hand_registers_with_no_lock_of_the_service_held(bool isOffered)
    {
        await using var link = await ServiceLink.Open();
        var (first, late) = (At(1, "first"), At(2, "late"));
        var service = ServiceOf([], first, late);
        await using var server = new InterceptedServer(link.Server);
        var isGiven = false;

        // the resolver another thread gives as the first is registered, by the offer or after it
        Action giving = () =>
        {
            server.Intercepted.Registering = null;
            isGiven = OnThread(() =>
            {
                service.On(late, Answered);

                return true;
            }).Wait(Patience, Cancelled);
        };

        if (isOffered)
        {
            service.Offer(server);
        }

        server.Intercepted.Registering = giving;
        service.On(first, Answered);

        if (!isOffered)
        {
            service.Offer(server);
        }

        Assert.True(isGiven);
        Assert.Null(await CodeOf(link, first));
        Assert.Null(await CodeOf(link, late));
    }

    [Fact]
    public async Task A_resolver_a_router_written_by_hand_refuses_after_the_offer_is_kept_by_neither()
    {
        await using var link = await ServiceLink.Open();
        var late = At(1, "late");
        var service = ServiceOf([], late);
        await using var server = new InterceptedServer(link.Server);

        service.Offer(server);
        server.Intercepted.Registering = () =>
        {
            server.Intercepted.Registering = null;

            throw new ArgumentException("no room", nameof(server));
        };
        Assert.Throws<ArgumentException>(() =>
        {
            service.On(late, Answered);
        });
        Assert.Equal([late.Procedure], service.ProceduresWithoutResolver());

        service.On(late, Answered);
        Assert.Null(await CodeOf(link, late));
    }

    [Fact]
    public async Task A_server_is_asked_for_its_sessions_admission_by_a_service_that_asks_for_a_session_alone()
    {
        await using var link = await ServiceLink.Open();
        var asked = 0;
        await using var server = new AskedServer(link.Server, () =>
        {
            asked += 1;
        });

        ServiceOf([At(1, "open")]).Offer(server);
        Assert.Equal(0, asked);

        ServiceOf([InSession(2, "guarded")]).Offer(server);
        Assert.Equal(1, asked);
    }

    [Fact]
    public async Task A_server_that_gives_no_admission_of_a_session_is_refused_a_service_that_asks_for_one()
    {
        await using var link = await ServiceLink.Open();
        await using var server = new AskedServer(link.Server, () =>
        {
        })
        {
            GivesNone = true,
        };
        var guarded = InSession(1, "guarded");

        Assert.StartsWith(
            "the server gives no admission of a session, which a procedure of the service asks for",
            RefusalOf(ServiceOf([guarded]), server),
            StringComparison.Ordinal);
        Assert.Null(RefusalOf(ServiceOf([At(2, "open")]), server));
        Assert.Equal(ProtocolCode.ProcedureUnknown, await CodeOf(link, guarded));
    }

    [Fact]
    public async Task An_offer_whose_application_s_code_fails_spends_its_service()
    {
        await using var link = await ServiceLink.Open();
        var (first, late) = (InSession(1, "first"), At(2, "late"));
        var service = ServiceOf([first], late);
        await using var server = new AskedServer(link.Server, () =>
        {
            throw new NotSupportedException("it fails");
        });

        Assert.Throws<NotSupportedException>(() =>
        {
            service.Offer(server);
        });
        Assert.Equal(
            "late is given to a service whose offer was refused",
            Assert.Throws<InvalidOperationException>(() =>
            {
                service.On(late, Answered);
            }).Message);
        Assert.Equal(ProtocolCode.ServiceUnknown, await CodeOf(link, late));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_resolver_a_router_written_by_hand_calls_before_its_registration_returns_may_notify(bool isOffered)
    {
        await using var link = await ServiceLink.Open();
        var news = MeetingProcedures.Notifying(new ProcedureAddress(9, 1), "news");
        var service = new ServiceServer<MeetingProcedures>([news]);
        var client = new ServiceClient<MeetingProcedures>([news], link.Client);
        var heard = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var server = new InterceptedServer(link.Server);

        // * the subscription is answered before the router's own call returns
        server.Intercepted.Registered = () =>
        {
            Assert.True(OnThread(() =>
            {
                return client.NotificationOf(news).Register("", (notification) =>
                {
                    heard.TrySetResult(notification);

                    return Task.CompletedTask;
                });
            }).Unwrap().Wait(Patience, Cancelled));
        };

        if (isOffered)
        {
            service.Offer(server);
        }

        service.On(news, async (_, response) =>
        {
            await response.RegisterNotification();
            await service.NotifierOf(news)("as it stands");
            await response.Answer("subscribed");
        });

        if (!isOffered)
        {
            service.Offer(server);
        }

        Assert.Equal("as it stands", await heard.Task.WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task A_resolver_a_router_written_by_hand_calls_then_refuses_notifies_nobody_once_refused()
    {
        await using var link = await ServiceLink.Open();
        var news = MeetingProcedures.Notifying(new ProcedureAddress(9, 1), "news");
        var service = new ServiceServer<MeetingProcedures>([news]);
        var client = new ServiceClient<MeetingProcedures>([news], link.Client);
        var heard = Channel.CreateUnbounded<string>();
        await using var server = new InterceptedServer(link.Server);

        service.Offer(server);

        // * Bead's router keeps it, with its subscriber: a notification still sent would be heard
        server.Intercepted.Registered = () =>
        {
            Assert.True(OnThread(() =>
            {
                return client.NotificationOf(news).Register("", (notification) =>
                {
                    return heard.Writer.WriteAsync(notification, Cancelled).AsTask();
                });
            }).Unwrap().Wait(Patience, Cancelled));

            throw new ArgumentException("no room", nameof(server));
        };
        Assert.Throws<ArgumentException>(() =>
        {
            service.On(news, async (_, response) =>
            {
                await response.RegisterNotification();
                await service.NotifierOf(news)("within the call");
                await response.Answer("subscribed");
            });
        });
        Assert.Equal([news.Procedure], service.ProceduresWithoutResolver());

        await service.NotifierOf(news)("once refused");
        await link.Server.Router.Notify(PayloadCodecs.Text.Encode("of the router"), new NotifyRequest { Procedure = news.Procedure.Address });

        Assert.Equal("within the call", await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled));
        Assert.Equal("of the router", await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task A_resolver_given_from_another_thread_as_its_offer_is_refused_is_registered_by_neither()
    {
        for (var round = 0; round < 50; round += 1)
        {
            await using var link = await ServiceLink.Open();
            using var starting = new Barrier(2);
            RequestProcedure<MeetingProcedures, string, string, NoFailure>[] all = [.. Enumerable.Range(1, 40).Select((id) =>
            {
                return At(id);
            })];
            var late = At(100, "late");
            var service = ServiceOf(all, late);
            var turns = round * 200;

            ServiceOf([all[^1]]).Offer(link.Server);

            var giving = OnThread(() =>
            {
                starting.SignalAndWait(Cancelled);

                // each round gives it a little later, so that it meets the offer at every point
                Thread.SpinWait(turns);

                return Record.Exception(() =>
                {
                    service.On(late, Answered);
                });
            });

            starting.SignalAndWait(Cancelled);
            Assert.StartsWith("p40 is already a registered resolver", RefusalOf(service, link.Server), StringComparison.Ordinal);

            if (await giving is { } refused)
            {
                Assert.Equal("late is given to a service whose offer was refused", Assert.IsType<InvalidOperationException>(refused).Message);
            }

            Assert.False(IsHeld(link.Server, late));
            Assert.False(IsHeld(link.Server, all[0]));
        }
    }
}
