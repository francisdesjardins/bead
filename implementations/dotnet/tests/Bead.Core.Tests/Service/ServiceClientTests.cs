using System.Threading.Channels;
using Bead.Codecs.V1;
using Bead.Protobuf;
using Google.Protobuf;

namespace Bead.Tests;

/// <summary>
/// <see cref="ServiceClient{TService}"/>: the greeter's client side, over a client linked in memory
/// to a server whose <see cref="ServiceServer{TService}"/> serves it; the twins of the
/// TypeScript side's <c>service/__tests__/client.test.ts</c>, but a command's unlisted code, which no C# failure
/// class holds.
/// </summary>
public sealed class ServiceClientTests
{
    [Fact]
    public async Task A_command_registration_refused_by_the_router_leaves_the_service_registration_free()
    {
        await using var link = await ServiceLink.Open();
        var client = new ServiceClient<GreeterProcedures>([GreeterProcedures.Clock], link.Client);
        var other = new ServiceClient<GreeterProcedures>([GreeterProcedures.Clock], link.Client);
        other.On(GreeterProcedures.Clock, (_, response) =>
        {
            return response.Answer("noon");
        });

        Exception? Register()
        {
            return Record.Exception(() =>
            {
                client.On(GreeterProcedures.Clock, (_, response) =>
                {
                    return response.Answer("midnight");
                });
            });
        }

        var first = Assert.IsType<ArgumentException>(Register());
        var second = Assert.IsType<ArgumentException>(Register());
        Assert.Equal(first.Message, second.Message);

        var greeter = GreeterOf();
        greeter.Offer(link.Server);
        Assert.Equal("noon", await greeter.CommandOf(GreeterProcedures.Clock, ServiceLink.Handle)("now").WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Reads_a_typed_proto_message_nested_100_deep_over_a_Bead_transport()
    {
        await using var link = await ServiceLink.Open();
        var codec = ProtoCodecs.Of<Probe>();
        var procedure = new RequestProcedure<GreeterProcedures, Probe, Probe, NoFailure>(
            new Procedure { ServiceId = 8, ServiceRevision = 1, ProcedureId = 41, ProcedureName = "deep" },
            new ProcedureBindings<Probe, Probe> { Admission = AdmissionRule.None, Request = codec, Result = codec });
        var server = new ServiceServer<GreeterProcedures>([procedure]);
        server.On(procedure, (request, response) => { return response.Answer(request.Payload); });
        server.Offer(link.Server);
        var client = new ServiceClient<GreeterProcedures>([procedure], link.Client);
        var payload = new Probe { Text = "leaf" };
        for (var depth = 0; depth < 100; depth += 1)
        {
            payload = new Probe { Child = payload };
        }

        var leaf = await client.RequesterOf(procedure)(payload).WaitAsync(Patience, Cancelled);
        for (var depth = 0; depth < 100; depth += 1)
        {
            Assert.NotNull(leaf.Child);
            leaf = leaf.Child;
        }
        Assert.Equal("leaf", leaf.Text);
    }

    // constants

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private static readonly AdmissionHook Loud = new()
    {
        Admits = (_) =>
        {
            return true;
        },
    };

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    private static ServiceServer<GreeterProcedures> GreeterOf()
    {
        return new ServiceServer<GreeterProcedures>(
            GreeterProcedures.All,
            new ServiceServerOptions<GreeterProcedures> { Admissions = new GreeterAdmissions { Loud = Loud } });
    }

    // definition

    [Fact]
    public async Task Admits_a_command_by_its_rule()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var client = new ServiceClient<GreeterProcedures>(GreeterProcedures.All, link.Client);

        greeter.On(GreeterProcedures.Login, (request, response) =>
        {
            link.Server.Sessions.Set(link.Server.Sessions.Create(request.ConnectionHandle));

            return response.Answer("in");
        });
        client.On(GreeterProcedures.Clock, (_, response) =>
        {
            return response.Answer("noon");
        });
        client.On(GreeterProcedures.Guarded, (request, response) =>
        {
            return response.Answer($"guarded {request.Payload}");
        });

        // * before the offer, no command is made: the refusal is the layer's, not the router's
        Assert.Throws<InvalidOperationException>(() =>
        {
            _ = greeter.CommandOf(GreeterProcedures.Guarded, ServiceLink.Handle)("who");
        });

        greeter.Offer(link.Server);

        Assert.Equal("noon", await greeter.CommandOf(GreeterProcedures.Clock, ServiceLink.Handle)("now").WaitAsync(Patience, Cancelled));
        var refusal = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return greeter.CommandOf(GreeterProcedures.Guarded, ServiceLink.Handle)("who").WaitAsync(Patience, Cancelled);
        });

        Assert.Equal((ushort)ProtocolCode.SessionRequired, refusal.Code);
        Assert.Equal("the call runs in no session", refusal.Detail);

        // a session learned by the client: the server's command runs in it
        await client.RequesterOf(GreeterProcedures.Login)("ada").WaitAsync(Patience, Cancelled);

        Assert.Equal("guarded who", await greeter.CommandOf(GreeterProcedures.Guarded, ServiceLink.Handle)("who").WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Refuses_a_command_admitted_by_a_hook_which_a_client_side_is_given_none_of()
    {
        await using var link = await ServiceLink.Open();

        foreach (var admission in new[]
        {
            AdmissionRule.Hook("loud"),
            AdmissionRule.AllOf([ListedAdmissionRule.Session, ListedAdmissionRule.Hook("loud")]),
        })
        {
            var clock = new CommandProcedure<GreeterProcedures, string, string, NoFailure>(
                new Procedure { ServiceId = 8, ProcedureId = 9, ProcedureName = "clock", ServiceRevision = 1 },
                new ProcedureBindings<string, string> { Admission = admission, Request = PayloadCodecs.Text, Result = PayloadCodecs.Text });
            var client = new ServiceClient<GreeterProcedures>([clock], link.Client);

            var refusal = Assert.Throws<ArgumentException>(() =>
            {
                client.On(clock, (_, response) =>
                {
                    return response.Answer("noon");
                });
            });

            Assert.StartsWith("clock is admitted by the hook loud, which a client side is given none of", refusal.Message, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task Makes_each_requester_and_notification_once_at_its_window()
    {
        await using var link = await ServiceLink.Open();
        var intercepted = new InterceptedClient(link.Client);
        var windows = new GreeterWindows { News = 4 };
        var client = new ServiceClient<GreeterProcedures>(GreeterProcedures.All, intercepted, new ServiceClientOptions<GreeterProcedures> { Windows = windows });

        Assert.Equal(4, client.NotificationOf(GreeterProcedures.News).Window);

        // * the notification's subscribing call is a requester of its own procedure, declared with it
        Assert.Equal(
            ["requester login", "requester news", "requester news", "requester sayHello", "requester shout", "requester whoami"],
            intercepted.Intercepted.Declared.Order(StringComparer.Ordinal));

        // the same procedure at the same window gives the same notification; at another, a refusal
        Assert.Same(
            client.NotificationOf(GreeterProcedures.News),
            new ServiceClient<GreeterProcedures>(GreeterProcedures.All, intercepted, new ServiceClientOptions<GreeterProcedures> { Windows = windows })
                .NotificationOf(GreeterProcedures.News));
        Assert.Throws<InvalidOperationException>(() =>
        {
            return new ServiceClient<GreeterProcedures>(GreeterProcedures.All, intercepted);
        });
    }

    [Fact]
    public async Task A_request_to_a_procedure_that_notifies_opens_no_subscription()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var client = new ServiceClient<GreeterProcedures>(GreeterProcedures.All, link.Client);
        var opened = new List<bool>();

        greeter.On(GreeterProcedures.News, (request, response) =>
        {
            opened.Add(request.Header.OpensSubscription);

            return response.Answer("headlines");
        });
        greeter.Offer(link.Server);

        Assert.Equal("headlines", await client.RequesterOf(GreeterProcedures.News)("today").WaitAsync(Patience, Cancelled));
        Assert.Equal([false], opened);
        Assert.Equal(0, (await link.Server.Router.Gauges().WaitAsync(Patience, Cancelled)).Counts["notifiedSubscriptions"]);
    }

    [Fact]
    public async Task Refuses_a_window_for_a_procedure_that_does_not_notify()
    {
        await using var link = await ServiceLink.Open();

        Assert.Throws<ArgumentException>(() =>
        {
            return new ServiceClient<GreeterProcedures>(
                GreeterProcedures.All,
                link.Client,
                new ServiceClientOptions<GreeterProcedures> { Windows = new AnyNames(windows: new Dictionary<string, int?> { ["sayHello"] = 1 }) });
        });
        Assert.Throws<ArgumentException>(() =>
        {
            return new ServiceClient<GreeterProcedures>(
                GreeterProcedures.All,
                link.Client,
                new ServiceClientOptions<GreeterProcedures> { Windows = new GreeterWindows { News = 0 } });
        });
    }

    [Fact]
    public async Task Refuses_two_procedures_at_one_address_under_two_names_or_one_before_its_windows()
    {
        await using var link = await ServiceLink.Open();
        var news = MeetingProcedures.Notifying(new ProcedureAddress(9, 2), "news");
        var other = MeetingProcedures.Notifying(new ProcedureAddress(9, 2), "other");

        foreach (var (procedures, refusal) in MeetingProcedures.SharedAddresses)
        {
            // * a window for no procedure that notifies, which a service of distinct addresses is refused for
            foreach (var windows in new[] { null, new MeetingProcedures { Gone = 1 } })
            {
                Assert.StartsWith(refusal, RefusalOf(procedures, windows), StringComparison.Ordinal);
            }
        }

        // * a client side refused makes nothing: its client takes the notification at another window
        Assert.StartsWith(
            "other is at 9/2, where the service holds news already",
            RefusalOf([news, other], new MeetingProcedures { News = 1 }),
            StringComparison.Ordinal);
        Assert.Equal(
            2,
            new ServiceClient<MeetingProcedures>([news], link.Client, new ServiceClientOptions<MeetingProcedures> { Windows = new MeetingProcedures { News = 2 } })
                .NotificationOf(news).Window);

        string RefusalOf(IReadOnlyList<IServiceProcedure<MeetingProcedures>> procedures, MeetingProcedures? windows)
        {
            return Assert.Throws<ArgumentException>(nameof(procedures), () =>
            {
                return new ServiceClient<MeetingProcedures>(procedures, link.Client, new ServiceClientOptions<MeetingProcedures> { Windows = windows });
            }).Message;
        }
    }

    [Fact]
    public async Task Refuses_a_second_service_id_and_one_name_at_two_addresses_before_its_windows()
    {
        await using var link = await ServiceLink.Open();

        foreach (var (procedures, refusal) in MeetingProcedures.RefusedLists)
        {
            // * a window for no procedure that notifies, which a sound list is refused for
            foreach (var windows in new[] { null, new MeetingProcedures { Gone = 1 } })
            {
                var refused = Assert.Throws<ArgumentException>("procedures", () =>
                {
                    return new ServiceClient<MeetingProcedures>(procedures, link.Client, new ServiceClientOptions<MeetingProcedures> { Windows = windows });
                });

                Assert.StartsWith(refusal, refused.Message, StringComparison.Ordinal);
            }
        }
    }

    [Fact]
    public async Task Refuses_to_answer_what_is_no_command_of_its_service_a_command_twice_and_a_window_of_what_it_does_not_hold()
    {
        await using var link = await ServiceLink.Open();
        var client = new ServiceClient<GreeterProcedures>(GreeterProcedures.All, link.Client);

        // * a descriptor the service does not hold, at its command's address, is no command it
        // answers: a request, or a name, does not compile
        var other = new CommandProcedure<GreeterProcedures, string, string, NoFailure>(
            GreeterProcedures.Clock.Procedure,
            GreeterProcedures.Clock.Bindings);

        Assert.StartsWith("clock is no procedure of this service", Assert.Throws<ArgumentException>(() =>
        {
            client.On(other, (_, response) =>
            {
                return response.Answer("noon");
            });
        }).Message, StringComparison.Ordinal);

        client.On(GreeterProcedures.Clock, (_, response) =>
        {
            return response.Answer("noon");
        });
        Assert.StartsWith("clock is already a registered resolver", Assert.Throws<ArgumentException>(() =>
        {
            client.On(GreeterProcedures.Clock, (_, response) =>
            {
                return response.Answer("noon");
            });
        }).Message, StringComparison.Ordinal);
        Assert.StartsWith("a window is given for toString, which is no procedure of this service that notifies", Assert.Throws<ArgumentException>(() =>
        {
            return new ServiceClient<GreeterProcedures>(
                GreeterProcedures.All,
                link.Client,
                new ServiceClientOptions<GreeterProcedures> { Windows = new AnyNames(windows: new Dictionary<string, int?> { ["toString"] = 1 }) });
        }).Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Fails_a_call_before_it_goes_with_PAYLOAD_INVALID_when_its_options_say_so_and_sends_nothing()
    {
        await using var link = await ServiceLink.Open();
        var server = new ServiceServer<CheckedProcedures>(CheckedProcedures.All);
        var sent = new List<string>();

        server.On(CheckedProcedures.Echo, (request, response) =>
        {
            sent.Add(request.Payload);

            return response.Answer(request.Payload);
        });
        server.Offer(link.Server);

        var validating = new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client, new ServiceClientOptions<CheckedProcedures> { Validates = true });
        var trusting = new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client);
        var steps = new List<DebugEvent>();

        link.Client.Services.Debug += (_, step) =>
        {
            steps.Add(step);
        };

        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return validating.RequesterOf(CheckedProcedures.Echo)("").WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(((ushort)ProtocolCode.PayloadInvalid, FailureScope.Protocol), (refused.Code, refused.Scope));
        Assert.Equal((FailureOrigin.Local, RouterSide.Client), (refused.Origin, refused.Side));
        Assert.Null(refused.DestinationId);
        Assert.Equal(CheckedProcedures.Detail, refused.Detail);
        Assert.Equal(CheckedProcedures.Echo.Procedure.Address, refused.ProcedureAddress);

        var violations = Violations.Of(refused.Failure);
        var violation = Assert.Single(violations.Violations);

        Assert.Equal(
            ("string.min_len", "must be at least 1 characters", "{\"min_len\":\"1\"}", (long?)0),
            (violation.RuleId, violation.Message, violation.Bounds?.GetRawText(), violations.More));

        // * a call refused before it goes: its tx step names no call, then its failure
        Assert.Equal(
            [(DebugDirection.Tx, (uint?)null), (DebugDirection.Rx, (uint?)null)],
            steps.Select((step) =>
            {
                return (step.Direction, step.CallId);
            }));

        // the server's layer holds it too: the request went, and its resolver never saw it
        Assert.Equal((ushort)ProtocolCode.PayloadInvalid, (await Assert.ThrowsAsync<FailureException>(() =>
        {
            return trusting.RequesterOf(CheckedProcedures.Echo)("").WaitAsync(Patience, Cancelled);
        })).Code);
        Assert.Empty(sent);

        // a value its rules take goes as ever
        Assert.Equal("hi", await validating.RequesterOf(CheckedProcedures.Echo)("hi").WaitAsync(Patience, Cancelled));
        Assert.Equal(["hi"], sent);
    }

    [Fact]
    public async Task Fails_a_call_whose_request_leaves_a_required_field_unset_before_anything_goes_and_sends_nothing()
    {
        await using var link = await ServiceLink.Open();
        var server = new ServiceServer<RequiredProcedures>([RequiredProcedures.RawEcho]);
        var client = new ServiceClient<RequiredProcedures>([RequiredProcedures.Echo], link.Client);
        var sent = new List<byte[]>();
        var steps = new List<DebugEvent>();

        server.On(RequiredProcedures.RawEcho, (request, response) =>
        {
            sent.Add(request.Payload.ToArray());

            return response.Answer(request.Payload);
        });
        server.Offer(link.Server);
        link.Client.Services.Debug += (_, step) =>
        {
            steps.Add(step);
        };

        // * the codec's own refusal, its writer's, thrown as the value is written (spec 17.2, item 4)
        var refused = await Assert.ThrowsAsync<FormatException>(() =>
        {
            return client.RequesterOf(RequiredProcedures.Echo)(RequiredProcedures.Unset).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(RequiredProcedures.Reason, refused.Message);
        Assert.Equal(RequiredProcedures.Words, refused.InnerException?.Message);

        // no call is made: no step told, nothing sent
        Assert.Empty(steps);
        Assert.Empty(sent);

        // a Probe whose needs is whole goes as ever
        var whole = new Probe { Needs = new Needs { Must = 1, Shade = Shade.Light } };

        Assert.Equal(whole, await client.RequesterOf(RequiredProcedures.Echo)(whole).WaitAsync(Patience, Cancelled));
        Assert.Equal([whole.ToByteArray()], sent);
    }

    [Fact]
    public async Task Fails_a_call_whose_result_leaves_a_required_field_unset_with_PAYLOAD_UNDECODABLE()
    {
        await using var link = await ServiceLink.Open();
        var server = new ServiceServer<RequiredProcedures>([RequiredProcedures.RawEcho]);
        var client = new ServiceClient<RequiredProcedures>([RequiredProcedures.Echo], link.Client);

        // * a peer of no such codec answers what the codec refuses to read (spec 17.9.7)
        server.On(RequiredProcedures.RawEcho, (_, response) =>
        {
            return response.Answer(RequiredProcedures.Unset.ToByteArray());
        });
        server.Offer(link.Server);

        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return client.RequesterOf(RequiredProcedures.Echo)(new Probe()).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(((ushort)ProtocolCode.PayloadUndecodable, FailureScope.Protocol), (refused.Code, refused.Scope));
        Assert.Equal((FailureOrigin.Local, RouterSide.Client), (refused.Origin, refused.Side));
    }

    [Fact]
    public async Task Validates_a_subscribing_request_as_a_plain_one_when_its_options_say_so()
    {
        await using var link = await ServiceLink.Open();
        var server = new ServiceServer<CheckedProcedures>(CheckedProcedures.All);
        var sent = new List<string>();

        server.On(CheckedProcedures.News, (request, response) =>
        {
            sent.Add(request.Payload);

            return response.Answer(request.Payload);
        });
        server.Offer(link.Server);

        var validating = new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client, new ServiceClientOptions<CheckedProcedures> { Validates = true });
        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return validating.NotificationOf(CheckedProcedures.News).Register("", (_) =>
            {
                return Task.CompletedTask;
            }).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal((ushort)ProtocolCode.PayloadInvalid, refused.Code);
        Assert.Equal(FailureOrigin.Local, refused.Origin);
        Assert.Equal(CheckedProcedures.Detail, refused.Detail);
        Assert.Empty(sent);
    }

    [Fact]
    public async Task A_second_client_side_of_one_contract_is_judged_by_its_rules_when_its_options_say_so_whatever_the_first_was_given()
    {
        await using var link = await ServiceLink.Open();
        var server = new ServiceServer<CheckedProcedures>(CheckedProcedures.All);

        server.On(CheckedProcedures.News, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        server.Offer(link.Server);

        var first = new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client);
        var second = new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client, new ServiceClientOptions<CheckedProcedures> { Validates = true });

        // refused before it goes, where the first's reaches the server
        Assert.Equal(((ushort)ProtocolCode.PayloadInvalid, FailureOrigin.Local), await RefusedBy(second));
        Assert.Equal(((ushort)ProtocolCode.PayloadInvalid, FailureOrigin.Peer), await RefusedBy(first));

        // asked for alike, one notification
        Assert.Same(
            first.NotificationOf(CheckedProcedures.News),
            new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client).NotificationOf(CheckedProcedures.News));
        Assert.Same(
            second.NotificationOf(CheckedProcedures.News),
            new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client, new ServiceClientOptions<CheckedProcedures> { Validates = true }).NotificationOf(CheckedProcedures.News));

        // joining a subscription sends no request, so nothing is judged
        await using var subscribed = await Registering(first, "flash");
        await using var joined = await Registering(second, "", new RegistrationOptions { JoinExisting = true });

        static Task<INotificationRegistration> Registering(ServiceClient<CheckedProcedures> client, string payload, RegistrationOptions? options = null)
        {
            return client.NotificationOf(CheckedProcedures.News).Register(payload, (_) =>
            {
                return Task.CompletedTask;
            }, options).WaitAsync(Patience, Cancelled);
        }

        static async Task<(ushort Code, FailureOrigin Origin)> RefusedBy(ServiceClient<CheckedProcedures> client)
        {
            var refused = await Assert.ThrowsAsync<FailureException>(() =>
            {
                return Registering(client, "");
            });

            return (refused.Code, refused.Origin);
        }
    }

    [Fact]
    public async Task Two_client_sides_of_one_descriptor_written_by_hand_read_a_notification_once()
    {
        await using var link = await ServiceLink.Open();
        var codec = new CountedText();
        var news = new RequestProcedure<CheckedProcedures, string, string, string, NoFailure>(
            CheckedProcedures.News.Procedure,
            new ProcedureBindings<string, string, string> { Admission = AdmissionRule.None, Notification = codec, Request = codec, Result = codec });
        var server = new ServiceServer<CheckedProcedures>([news]);
        var heard = Channel.CreateUnbounded<string>();

        server.On(news, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        server.Offer(link.Server);

        await using var first = await Hearing("first");
        await using var second = await Hearing("second");

        var before = codec.Read;

        await server.NotifierOf(news)("flash").WaitAsync(Patience, Cancelled);
        Assert.Equal(["first flash", "second flash"], new[]
        {
            await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled),
            await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled),
        });
        Assert.Equal(1, codec.Read - before);

        // a client side of its own each time
        Task<INotificationRegistration> Hearing(string name)
        {
            return new ServiceClient<CheckedProcedures>([news], link.Client).NotificationOf(news).Register("news", async (value) =>
            {
                await heard.Writer.WriteAsync($"{name} {value}", Cancelled);
            }).WaitAsync(Patience, Cancelled);
        }
    }

    [Fact]
    public async Task Answers_PAYLOAD_INVALID_to_a_command_its_rules_refuse_before_its_resolver()
    {
        await using var link = await ServiceLink.Open();
        var server = new ServiceServer<CheckedProcedures>(CheckedProcedures.All);
        var client = new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client);
        var heard = new List<string>();

        client.On(CheckedProcedures.Shout, (request, response) =>
        {
            heard.Add(request.Payload);

            return response.Answer(request.Payload.ToUpperInvariant());
        });
        server.Offer(link.Server);

        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return server.CommandOf(CheckedProcedures.Shout, ServiceLink.Handle)("").WaitAsync(Patience, Cancelled);
        });

        Assert.Equal((ushort)ProtocolCode.PayloadInvalid, refused.Code);
        Assert.Equal(FailureOrigin.Peer, refused.Origin);
        Assert.Equal(CheckedProcedures.Detail, refused.Detail);
        Assert.Empty(heard);

        // * a refusal leaves the next command alone
        Assert.Equal("HI", await server.CommandOf(CheckedProcedures.Shout, ServiceLink.Handle)("hi").WaitAsync(Patience, Cancelled));
        Assert.Equal(["hi"], heard);
    }

    // debugging 9.6.5
    [Fact]
    public async Task Counts_a_call_its_rules_refuse_before_it_goes_as_PAYLOAD_INVALID_started_and_ended_in_its_turn()
    {
        var registry = new MetricsRegistry();

        await using var link = await ServiceLink.Open(registry);
        var server = new ServiceServer<CheckedProcedures>(CheckedProcedures.All);

        server.On(CheckedProcedures.Echo, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        server.Offer(link.Server);

        var validating = new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client, new ServiceClientOptions<CheckedProcedures> { Validates = true });
        var steps = new List<(Exception? Error, DebugEvent Step)>();

        link.Client.Services.Debug += (error, step) =>
        {
            steps.Add((error, step));
        };

        // * every turn of its router held behind a gate, the call queued, then a read queued right
        // behind it: what the call did in its own turn is counted by then, and nothing after
        var loop = link.Client.Router.Core.Loop;
        string? inItsTurn = null;
        Task refusing;

        using (var gate = new ManualResetEventSlim())
        {
            loop.Post(() =>
            {
                gate.Wait(Patience);
            });
            refusing = validating.RequesterOf(CheckedProcedures.Echo)("");
            loop.Post(() =>
            {
                inItsTurn = registry.Exposition().Text;
            });
            gate.Set();
        }

        Assert.Equal((ushort)ProtocolCode.PayloadInvalid, (await Assert.ThrowsAsync<FailureException>(() =>
        {
            return refusing.WaitAsync(Patience, Cancelled);
        })).Code);
        await loop.WhenIdle().WaitAsync(Patience, Cancelled);

        Assert.Contains("bead_client_call_started_total{rpc_method=\"8/echo\"} 1\n", inItsTurn, StringComparison.Ordinal);
        Assert.Contains(
            "bead_client_call_handled_total{rpc_method=\"8/echo\",error_type=\"PAYLOAD_INVALID\",rpc_status_code=\"PAYLOAD_INVALID\"} 1\n",
            inItsTurn,
            StringComparison.Ordinal);
        Assert.Contains("rpc_client_call_duration_seconds_count{rpc_system_name=\"bead\",rpc_method=\"8/echo\",error_type=\"PAYLOAD_INVALID\",rpc_status_code=\"PAYLOAD_INVALID\"} 1\n", inItsTurn, StringComparison.Ordinal);

        // * its tx step told as it was refused, naming no call, then its failure
        Assert.Equal(2, steps.Count);
        Assert.Equal((DebugDirection.Tx, (uint?)null, (object?)""), (steps[0].Step.Direction, steps[0].Step.CallId, steps[0].Step.Tx));
        Assert.Null(steps[0].Error);
        Assert.Equal((DebugDirection.Rx, (uint?)null), (steps[1].Step.Direction, steps[1].Step.CallId));
        Assert.Equal((ushort)ProtocolCode.PayloadInvalid, Assert.IsType<FailureException>(steps[1].Error).Code);
    }

    // a text codec as an application writes one, which counts what it reads
    private sealed class CountedText : IPayloadCodec<string>
    {
        private int _read;

        public int Read
        {
            get
            {
                return Volatile.Read(ref _read);
            }
        }

        public string Decode(ReadOnlyMemory<byte> payload)
        {
            Interlocked.Increment(ref _read);

            return PayloadCodecs.Text.Decode(payload);
        }

        public ReadOnlyMemory<byte> Encode(string value)
        {
            return PayloadCodecs.Text.Encode(value);
        }
    }
}
