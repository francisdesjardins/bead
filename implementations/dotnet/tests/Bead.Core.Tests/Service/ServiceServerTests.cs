using System.Collections.Concurrent;
using System.Text.Json;
using System.Threading.Channels;
using Bead.Codecs.V1;
using Bead.Interop;
using Google.Protobuf;

namespace Bead.Tests;

/// <summary>
/// <see cref="ServiceServer{TService}"/>: the greeter's server side, offered on a server
/// linked in memory to a client whose <see cref="ServiceClient{TService}"/> calls it; the twins of
/// the TypeScript side's <c>service/__tests__/server.test.ts</c>, but the unlisted code, which no C# failure
/// class holds.
/// </summary>
public sealed class ServiceServerTests
{
    // constants

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    // a handle no connection has
    private const string Nobody = "type=MEMORY;ip=local;ordinal=99";

    // a hook that admits every call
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

    // the greeter's server side, its hook admitting every call unless one is given
    private static ServiceServer<GreeterProcedures> GreeterOf(AdmissionHook? hook = null)
    {
        return new ServiceServer<GreeterProcedures>(
            GreeterProcedures.All,
            new ServiceServerOptions<GreeterProcedures> { Admissions = new GreeterAdmissions { Loud = hook ?? Loud } });
    }

    private static ServiceClient<GreeterProcedures> ClientOf(ServiceLink link)
    {
        return new ServiceClient<GreeterProcedures>(GreeterProcedures.All, link.Client);
    }

    // what a call fails with, by its code
    private static async Task<ushort> CodeOf(Task call)
    {
        var failure = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return call.WaitAsync(Patience, Cancelled);
        });

        return failure.Code;
    }

    private static Task Answered(IServiceResponse<string, NoFailure> response)
    {
        return response.Answer("x");
    }

    private static JsonElement JsonOf(string text)
    {
        return JsonSerializer.SerializeToElement(text);
    }

    // the interop's service, as generated code gives it, offered on no server
    private static InteropServer UnofferedInterop()
    {
        return new InteropServer(new ServiceServerOptions<InteropProcedures> { Admissions = new InteropAdmissions { Known = Loud, Nobody = Loud, Writer = Loud } });
    }

    // the service of several rules offered on a link: Asked holds each hook's name as it is asked,
    // and one refuses while Refusing holds its name, and throws while Throwing does
    private sealed class Several
    {
        public Several(ServiceLink link)
        {
            var service = new ServiceServer<SeveralProcedures>(SeveralProcedures.All, new ServiceServerOptions<SeveralProcedures>
            {
                Admissions = new SeveralAdmissions(new Dictionary<string, AdmissionHook>
                {
                    ["staff"] = HookOf("staff", "staff alone"),
                    ["writer"] = HookOf("writer", "writers alone"),
                }),
            });

            service.On(SeveralProcedures.Login, (request, response) =>
            {
                link.Server.Sessions.Set(link.Server.Sessions.Create(request.ConnectionHandle) with { Data = request.Payload });

                return response.Answer("in");
            });
            service.On(SeveralProcedures.Edit, (request, response) =>
            {
                return response.Answer($"edited {request.Payload}");
            });
            service.On(SeveralProcedures.Publish, (request, response) =>
            {
                return response.Answer($"published {request.Payload}");
            });
            service.On(SeveralProcedures.Write, (request, response) =>
            {
                return response.Answer($"wrote {request.Payload}");
            });
            service.Offer(link.Server);
        }

        public ConcurrentQueue<string> Asked { get; } = [];

        public ConcurrentDictionary<string, bool> Refusing { get; } = new();

        public ConcurrentDictionary<string, bool> Throwing { get; } = new();

        private AdmissionHook HookOf(string name, string detail)
        {
            return new AdmissionHook
            {
                Admits = (_) =>
                {
                    Asked.Enqueue(name);

                    if (Throwing.ContainsKey(name))
                    {
                        throw new InvalidOperationException($"{name} breaks");
                    }

                    return !Refusing.ContainsKey(name);
                },
                Detail = detail,
            };
        }
    }

    // the code and the detail a call of the service of several rules fails with
    private static async Task<(ProtocolCode Code, string Detail)> FailureOf(Task call)
    {
        var failure = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return call.WaitAsync(Patience, Cancelled);
        });

        return ((ProtocolCode)failure.Code, failure.Detail);
    }

    // the hooks of a service whose procedures name none
    private sealed class UnnamedHook : IServiceAdmissions<MeetingProcedures>
    {
        public IReadOnlyDictionary<string, AdmissionHook> ToDictionary()
        {
            return new Dictionary<string, AdmissionHook> { ["loud"] = Loud };
        }
    }

    // a procedure a caller wrote itself, which the service layer never described
    private sealed class Undescribed : IServiceProcedure<GreeterProcedures>
    {
        public Procedure Procedure
        {
            get
            {
                return GreeterProcedures.SayHello.Procedure;
            }
        }

        public AdmissionRule Admission
        {
            get
            {
                return AdmissionRule.None;
            }
        }
    }

    // definition

    [Fact]
    public async Task A_notifying_resolver_answers_an_admission_failure_with_its_code_and_detail()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var client = ClientOf(link);

        greeter.On(GreeterProcedures.News, (_, response) =>
        {
            return response.Fail(AdmissionFailure.AccessDenied("news refused"));
        });
        greeter.Offer(link.Server);
        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return client.NotificationOf(GreeterProcedures.News).Register("subscribe", (_) =>
            {
                return Task.CompletedTask;
            }).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal((ushort)ProtocolCode.AccessDenied, refused.Code);
        Assert.Equal("news refused", refused.Detail);
    }

    [Fact]
    public async Task Admits_every_call_with_none()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var client = ClientOf(link);

        greeter.On(GreeterProcedures.SayHello, (request, response) =>
        {
            return response.Answer($"Hello, {request.Payload}!");
        });
        greeter.Offer(link.Server);

        Assert.Equal("Hello, Bead!", await client.RequesterOf(GreeterProcedures.SayHello)("Bead").WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Refuses_a_call_in_no_session_SESSION_REQUIRED()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var client = ClientOf(link);

        greeter.On(GreeterProcedures.Whoami, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        greeter.Offer(link.Server);

        Assert.Equal((ushort)ProtocolCode.SessionRequired, await CodeOf(client.RequesterOf(GreeterProcedures.Whoami)("who")));
    }

    [Fact]
    public async Task Refuses_with_a_hook_s_detail_ACCESS_DENIED_in_a_session_or_in_none()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf(new AdmissionHook
        {
            Admits = (_) =>
            {
                return false;
            },
            Detail = "too quiet",
        });
        var client = ClientOf(link);
        var refusals = new List<(ushort Code, string Detail)>();

        greeter.On(GreeterProcedures.Login, (request, response) =>
        {
            link.Server.Sessions.Set(link.Server.Sessions.Create(request.ConnectionHandle));

            return response.Answer("in");
        });
        greeter.On(GreeterProcedures.Shout, (request, response) =>
        {
            return response.Answer(request.Payload.ToUpperInvariant());
        });
        greeter.Offer(link.Server);

        foreach (var _ in new[] { "none", "in one" })
        {
            var refusal = await Assert.ThrowsAsync<FailureException>(() =>
            {
                return client.RequesterOf(GreeterProcedures.Shout)("hi").WaitAsync(Patience, Cancelled);
            });

            refusals.Add((refusal.Code, refusal.Detail));
            await client.RequesterOf(GreeterProcedures.Login)("ada").WaitAsync(Patience, Cancelled);
        }

        Assert.Equal([((ushort)ProtocolCode.AccessDenied, "too quiet"), ((ushort)ProtocolCode.AccessDenied, "too quiet")], refusals);
    }

    [Fact]
    public async Task Answers_PROCEDURE_FAILED_to_a_hook_that_throws_and_reports_it()
    {
        await using var link = await ServiceLink.Open();
        var thrown = new InvalidOperationException("the hook broke");
        var greeter = GreeterOf(new AdmissionHook
        {
            Admits = (_) =>
            {
                throw thrown;
            },
        });
        var client = ClientOf(link);
        var reported = new TaskCompletionSource<(Exception Reason, string? ConnectionHandle)>(TaskCreationOptions.RunContinuationsAsynchronously);

        link.Server.Router.Error += (reason, connectionHandle) =>
        {
            reported.TrySetResult((reason, connectionHandle));
        };
        greeter.On(GreeterProcedures.Shout, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        greeter.Offer(link.Server);

        Assert.Equal((ushort)ProtocolCode.ProcedureFailed, await CodeOf(client.RequesterOf(GreeterProcedures.Shout)("hi")));

        // * reported with the connection of the call it failed
        var (reason, connectionHandle) = await reported.Task.WaitAsync(Patience, Cancelled);

        Assert.Same(thrown, reason);
        Assert.Equal(ServiceLink.Handle, connectionHandle);
        Assert.Single(link.Reported);
    }

    [Fact]
    public async Task A_resolver_its_server_refuses_once_its_service_is_offered_is_not_kept()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();

        greeter.Offer(link.Server);
        link.Server.Services.GetRequestResolver(
            GreeterProcedures.Whoami.Procedure,
            new RequestResolverDependencies<JsonElement, JsonElement> { Serializer = new JsonPayloads() })((request, response) =>
        {
            return response.Answer(request.Payload);
        });

        var without = greeter.ProceduresWithoutResolver();

        // its address is another's on that server: refused each time for that, and still without one
        for (var times = 0; times < 2; times += 1)
        {
            Assert.Throws<ArgumentException>(() =>
            {
                greeter.On(GreeterProcedures.Whoami, (_, response) =>
                {
                    return Answered(response);
                });
            });
            Assert.Equal(without, greeter.ProceduresWithoutResolver());
        }
    }

    [Fact]
    public void Refuses_a_hook_the_options_lack_one_no_procedure_names_and_one_that_is_no_hook()
    {
        Assert.Throws<ArgumentException>(() =>
        {
            return new ServiceServer<GreeterProcedures>(
                GreeterProcedures.All,
                new ServiceServerOptions<GreeterProcedures> { Admissions = new GreeterAdmissions { Loud = null! } });
        });
        Assert.Throws<ArgumentException>(() =>
        {
            return new ServiceServer<GreeterProcedures>(
                GreeterProcedures.All,
                new ServiceServerOptions<GreeterProcedures> { Admissions = new GreeterAdmissions { Loud = new AdmissionHook { Admits = null! } } });
        });
        Assert.Throws<ArgumentException>(() =>
        {
            return new ServiceServer<GreeterProcedures>(GreeterProcedures.All, new ServiceServerOptions<GreeterProcedures> { Admissions = new AnyNames() });
        });
        Assert.Throws<ArgumentException>(() =>
        {
            return new ServiceServer<GreeterProcedures>(
                GreeterProcedures.All,
                new ServiceServerOptions<GreeterProcedures> { Admissions = new AnyNames(new Dictionary<string, AdmissionHook> { ["loud"] = Loud, ["quiet"] = Loud }) });
        });

        // each hook given is checked in turn, as the TypeScript side checks it
        var first = Assert.Throws<ArgumentException>(() =>
        {
            return new ServiceServer<GreeterProcedures>(
                GreeterProcedures.All,
                new ServiceServerOptions<GreeterProcedures> { Admissions = new AnyNames(new Dictionary<string, AdmissionHook> { ["loud"] = null!, ["quiet"] = Loud }) });
        });

        Assert.StartsWith("the hook loud admits by a function", first.Message, StringComparison.Ordinal);

        // and one of a list alike, its second rule among them
        var second = Assert.Throws<ArgumentException>(() =>
        {
            return new ServiceServer<SeveralProcedures>(
                SeveralProcedures.All,
                new ServiceServerOptions<SeveralProcedures> { Admissions = new SeveralAdmissions(new Dictionary<string, AdmissionHook> { ["staff"] = Loud }) });
        });

        Assert.StartsWith("edit is admitted by the hook writer, which the options do not give", second.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Asks_the_rules_of_an_admission_in_the_order_written_and_answers_with_the_first_that_refuses_its_code_and_its_detail()
    {
        await using var link = await ServiceLink.Open();
        var several = new Several(link);
        var client = new ServiceClient<SeveralProcedures>(SeveralProcedures.All, link.Client);
        var edit = client.RequesterOf(SeveralProcedures.Edit);
        var publish = client.RequesterOf(SeveralProcedures.Publish);

        // * in no session: the session is asked first by one, last by the other
        Assert.Equal((ProtocolCode.SessionRequired, "the call runs in no session"), await FailureOf(edit("a")));
        several.Refusing["writer"] = true;
        Assert.Equal((ProtocolCode.AccessDenied, "writers alone"), await FailureOf(publish("a")));
        Assert.Equal(["writer"], several.Asked);

        // in one: the first hook written that refuses answers, though both would
        await client.RequesterOf(SeveralProcedures.Login)("ada").WaitAsync(Patience, Cancelled);
        several.Refusing["staff"] = true;
        several.Asked.Clear();
        Assert.Equal((ProtocolCode.AccessDenied, "staff alone"), await FailureOf(edit("a")));
        several.Refusing.Remove("staff", out _);
        Assert.Equal((ProtocolCode.AccessDenied, "writers alone"), await FailureOf(edit("a")));
        Assert.Equal(["staff", "staff", "writer"], several.Asked);

        // and none of them refusing, the call reaches its resolver
        several.Refusing.Clear();
        Assert.Equal("edited a", await edit("a").WaitAsync(Patience, Cancelled));
        Assert.Equal("published a", await publish("a").WaitAsync(Patience, Cancelled));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Runs_the_resolver_of_a_call_whose_admission_disposed_of_its_server_if_dispatch_wins_the_turn(bool startsImmediately)
    {
        var scheduler = new AdmissionDispatchScheduler(startsImmediately);
        await using var link = await ServiceLink.Open(resolverScheduler: scheduler);
        var ran = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var disposed = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);
        var service = new ServiceServer<SeveralProcedures>(SeveralProcedures.All, new ServiceServerOptions<SeveralProcedures>
        {
            Admissions = new SeveralAdmissions(new Dictionary<string, AdmissionHook>
            {
                ["staff"] = Loud,
                ["writer"] = new AdmissionHook
                {
                    Admits = (_) =>
                    {
                        disposed.SetResult(link.Server.DisposeAsync().AsTask());

                        return true;
                    },
                },
            }),
        });

        service.On(SeveralProcedures.Write, (_, response) =>
        {
            ran.SetResult();

            return response.Answer("wrote");
        });
        service.Offer(link.Server);

        var call = new ServiceClient<SeveralProcedures>(SeveralProcedures.All, link.Client).RequesterOf(SeveralProcedures.Write)("a");
        var dispatch = await scheduler.Queued.WaitAsync(Patience, Cancelled);

        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return call.WaitAsync(Patience, Cancelled);
        });
        await (await disposed.Task.WaitAsync(Patience, Cancelled)).WaitAsync(Patience, Cancelled);
        if (!startsImmediately)
        {
            scheduler.Run(dispatch);
        }

        Assert.Equal(startsImmediately, ran.Task.IsCompletedSuccessfully);
    }

    private sealed class AdmissionDispatchScheduler(bool startsImmediately) : TaskScheduler
    {
        private readonly TaskCompletionSource<Task> _first = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task<Task> Queued
        {
            get { return _first.Task; }
        }

        public void Run(Task task)
        {
            Assert.True(TryExecuteTask(task));
        }

        protected override void QueueTask(Task task)
        {
            // Hold only the first dispatch so the test can let disposal finish before it starts.
            if (!_first.TrySetResult(task) || startsImmediately)
            {
                Run(task);
            }
        }

        protected override bool TryExecuteTaskInline(Task task, bool taskWasPreviouslyQueued)
        {
            return false;
        }

        protected override IEnumerable<Task> GetScheduledTasks()
        {
            return [];
        }
    }

    [Fact]
    public async Task Asks_no_rule_after_the_one_that_refuses_nor_after_one_that_throws()
    {
        await using var link = await ServiceLink.Open();
        var several = new Several(link);
        var client = new ServiceClient<SeveralProcedures>(SeveralProcedures.All, link.Client);
        var edit = client.RequesterOf(SeveralProcedures.Edit);

        await client.RequesterOf(SeveralProcedures.Login)("ada").WaitAsync(Patience, Cancelled);

        // * the rules are asked in one turn, which ends before its answer goes: a rule asked wrongly
        // is in the list once the caller holds that answer
        several.Refusing["staff"] = true;
        Assert.Equal((ProtocolCode.AccessDenied, "staff alone"), await FailureOf(edit("a")));
        Assert.Equal(["staff"], several.Asked);

        several.Refusing.Clear();
        several.Throwing["staff"] = true;
        Assert.Equal((ProtocolCode.ProcedureFailed, ""), await FailureOf(edit("a")));
        Assert.Equal(["staff", "staff"], several.Asked);
        Assert.Equal("staff breaks", (await link.FirstReported.WaitAsync(Patience, Cancelled)).Message);
    }

    [Fact]
    public async Task Hands_every_rule_of_an_admission_the_session_its_call_resolved_to_though_one_of_them_ended_it()
    {
        await using var link = await ServiceLink.Open();
        var seen = new ConcurrentQueue<object?>();
        var service = new ServiceServer<SeveralProcedures>(SeveralProcedures.All, new ServiceServerOptions<SeveralProcedures>
        {
            Admissions = new SeveralAdmissions(new Dictionary<string, AdmissionHook>
            {
                ["staff"] = new()
                {
                    Admits = (request) =>
                    {
                        seen.Enqueue(request.Session?.Data);
                        link.Server.Sessions.Delete(request.ConnectionHandle);

                        return true;
                    },
                },
                ["writer"] = new()
                {
                    Admits = (request) =>
                    {
                        seen.Enqueue(request.Session?.Data);

                        return true;
                    },
                },
            }),
        });
        var client = new ServiceClient<SeveralProcedures>(SeveralProcedures.All, link.Client);

        service.On(SeveralProcedures.Login, (request, response) =>
        {
            link.Server.Sessions.Set(link.Server.Sessions.Create(request.ConnectionHandle) with { Data = request.Payload });

            return response.Answer("in");
        });
        service.On(SeveralProcedures.Edit, (request, response) =>
        {
            return response.Answer($"{request.Session?.Data}");
        });
        service.Offer(link.Server);

        await client.RequesterOf(SeveralProcedures.Login)("ada").WaitAsync(Patience, Cancelled);

        Assert.Equal("ada", await client.RequesterOf(SeveralProcedures.Edit)("a").WaitAsync(Patience, Cancelled));
        Assert.Equal(["ada", "ada"], seen);
        Assert.Null(link.Server.Sessions.Get(ServiceLink.Handle));
    }

    [Fact]
    public async Task Tells_the_hook_that_refused_a_call_by_the_name_its_contract_gives_it_and_no_reason_and_tells_none_that_throws()
    {
        await using var link = await ServiceLink.Open();
        var several = new Several(link);
        var client = new ServiceClient<SeveralProcedures>(SeveralProcedures.All, link.Client);
        var told = new ConcurrentQueue<(ProtocolCode Code, string? Hook, string? Reason, ushort ProcedureId)>();
        var all = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        link.Server.Router.AccessRefused += (refusal) =>
        {
            Assert.Equal(AccessRefusalStage.Admission, refusal.Stage);
            told.Enqueue((refusal.Code, refusal.Hook, refusal.Reason, refusal.ProcedureId));

            if (refusal.ProcedureId == 4)
            {
                all.TrySetResult();
            }
        };

        // * the call whose hook throws first, then those refused: each is told in its call's own turn,
        // so the first, told wrongly, would stand before the others
        several.Throwing["writer"] = true;
        Assert.Equal((ProtocolCode.ProcedureFailed, ""), await FailureOf(client.RequesterOf(SeveralProcedures.Publish)("a")));
        several.Throwing.Clear();
        several.Refusing["writer"] = true;
        await FailureOf(client.RequesterOf(SeveralProcedures.Publish)("a"));
        await FailureOf(client.RequesterOf(SeveralProcedures.Edit)("a"));

        // a hook alone is told as one of several is
        await FailureOf(client.RequesterOf(SeveralProcedures.Write)("a"));
        await all.Task.WaitAsync(Patience, Cancelled);

        Assert.Equal(
            [
                (ProtocolCode.AccessDenied, "writer", null, 3),
                (ProtocolCode.SessionRequired, null, "requireSession", 2),
                (ProtocolCode.AccessDenied, "writer", null, 4),
            ],
            told);
    }

    // decision 0047: the hooks are required exactly when a procedure names one, refused as the
    // service is built where the TypeScript side's types refuse them
    [Fact]
    public void Refuses_options_without_admissions_where_a_procedure_names_a_hook()
    {
        const string Refusal = "shout is admitted by the hook loud, which the options do not give";

        Assert.All(
            new Func<ServiceServer<GreeterProcedures>>[]
            {
                () =>
                {
                    return new ServiceServer<GreeterProcedures>(GreeterProcedures.All);
                },
                () =>
                {
                    return new ServiceServer<GreeterProcedures>(GreeterProcedures.All, new ServiceServerOptions<GreeterProcedures>());
                },
                () =>
                {
                    return new ServiceServer<GreeterProcedures>(GreeterProcedures.All, new ServiceServerOptions<GreeterProcedures> { FailFast = true });
                },
            },
            (building) =>
            {
                Assert.StartsWith(Refusal, Assert.Throws<ArgumentException>(building).Message, StringComparison.Ordinal);
            });
    }

    [Fact]
    public async Task Answers_a_failure_its_procedure_lists()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var client = ClientOf(link);

        greeter.On(GreeterProcedures.SayHello, (request, response) =>
        {
            return request.Payload.Length == 0
                ? response.Fail(SayHelloFailure.NobodyToGreet, "a name is needed")
                : response.Answer($"Hello, {request.Payload}!");
        });
        greeter.Offer(link.Server);

        var failure = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return client.RequesterOf(GreeterProcedures.SayHello)("").WaitAsync(Patience, Cancelled);
        });

        Assert.True(GreeterProcedures.Failures.Is(failure, SayHelloFailure.NobodyToGreet));
        Assert.Equal(((ushort)1, "a name is needed"), (failure.Code, failure.Detail));
    }

    [Fact]
    public void Refuses_a_procedure_the_service_layer_did_not_describe()
    {
        var refused = Assert.Throws<ArgumentException>(() =>
        {
            return new ServiceServer<GreeterProcedures>([new Undescribed()]);
        });

        Assert.Equal("sayHello is no descriptor of the service layer's: a RequestProcedure or a CommandProcedure (Parameter 'procedure')", refused.Message);
    }

    [Fact]
    public void Refuses_two_procedures_at_one_address_under_two_names_or_one_before_its_hooks()
    {
        // * a hook no procedure names, which a service of distinct addresses is refused for
        var hooked = new ServiceServerOptions<MeetingProcedures> { Admissions = new UnnamedHook() };

        foreach (var (procedures, refusal) in MeetingProcedures.SharedAddresses)
        {
            foreach (var options in new[] { new ServiceServerOptions<MeetingProcedures>(), hooked })
            {
                var refused = Assert.Throws<ArgumentException>("procedures", () =>
                {
                    return new ServiceServer<MeetingProcedures>(procedures, options);
                });

                Assert.StartsWith(refusal, refused.Message, StringComparison.Ordinal);
            }
        }
    }

    [Fact]
    public void Refuses_a_second_service_id_and_one_name_at_two_addresses_before_its_hooks()
    {
        // * a hook no procedure names, which a sound list is refused for
        var hooked = new ServiceServerOptions<MeetingProcedures> { Admissions = new UnnamedHook() };

        foreach (var (procedures, refusal) in MeetingProcedures.RefusedLists)
        {
            foreach (var options in new[] { new ServiceServerOptions<MeetingProcedures>(), hooked })
            {
                var refused = Assert.Throws<ArgumentException>("procedures", () =>
                {
                    return new ServiceServer<MeetingProcedures>(procedures, options);
                });

                Assert.StartsWith(refusal, refused.Message, StringComparison.Ordinal);
            }
        }
    }

    [Fact]
    public async Task Serves_and_calls_each_of_two_procedures_of_one_name_at_its_own_address()
    {
        await using var link = await ServiceLink.Open();
        var heard = Channel.CreateUnbounded<string>();
        var sides = new List<(string Place, Notifier<string> Notify)>();
        var wanted = new List<string>();

        // * a list holds a name once: two services of one id, each with its own three procedures
        foreach (var (first, window) in new (ushort, int)[] { (1, 3), (2, 5) })
        {
            var place = $"at {first}";
            var ask = MeetingProcedures.Request(new ProcedureAddress(9, first), "ask");
            var news = MeetingProcedures.Notifying(new ProcedureAddress(9, (ushort)(first + 2)), "news");
            var tick = MeetingProcedures.Command(new ProcedureAddress(9, (ushort)(first + 4)), "tick");
            IServiceProcedure<MeetingProcedures>[] procedures = [ask, news, tick];
            var service = new ServiceServer<MeetingProcedures>(procedures);
            var client = new ServiceClient<MeetingProcedures>(
                procedures,
                link.Client,
                new ServiceClientOptions<MeetingProcedures> { Windows = new MeetingProcedures { News = window } });

            service.On(ask, (_, response) =>
            {
                return response.Answer(place);
            });
            service.On(news, async (_, response) =>
            {
                await response.RegisterNotification();
                await response.Answer(place);
            });
            client.On(tick, (_, response) =>
            {
                return response.Answer(place);
            });
            service.Offer(link.Server);

            Assert.Equal(place, await client.RequesterOf(ask)("").WaitAsync(Patience, Cancelled));
            Assert.Equal(place, await service.CommandOf(tick, ServiceLink.Handle)("").WaitAsync(Patience, Cancelled));
            Assert.Equal(window, client.NotificationOf(news).Window);

            await client.NotificationOf(news).Register("", (said) =>
            {
                heard.Writer.TryWrite($"{place}: {said}");

                return Task.CompletedTask;
            }).WaitAsync(Patience, Cancelled);
            sides.Add((place, service.NotifierOf(news)));
        }

        // * a second round: one of the first, heard by the other too, would be told before it
        foreach (var round in new[] { "first", "second" })
        {
            foreach (var (place, notify) in sides)
            {
                wanted.Add($"{place}: {place} {round}");
                await notify($"{place} {round}").WaitAsync(Patience, Cancelled);
            }
        }

        foreach (var said in wanted)
        {
            Assert.Equal(said, await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled));
        }
    }

    [Fact]
    public async Task Serves_a_request_and_a_command_at_one_address_through_two_service_servers_and_two_client_sides()
    {
        await using var link = await ServiceLink.Open();
        var asked = MeetingProcedures.Request(new ProcedureAddress(9, 1), "ping");
        var commanded = MeetingProcedures.Command(new ProcedureAddress(9, 1), "ping");
        var answering = new ServiceServer<MeetingProcedures>([asked]);
        var commanding = new ServiceServer<MeetingProcedures>([commanded]);
        var requesting = new ServiceClient<MeetingProcedures>([asked], link.Client);
        var obeying = new ServiceClient<MeetingProcedures>([commanded], link.Client);

        answering.On(asked, (_, response) =>
        {
            return response.Answer("the server");
        });
        obeying.On(commanded, (_, response) =>
        {
            return response.Answer("the client");
        });
        answering.Offer(link.Server);
        commanding.Offer(link.Server);

        Assert.Equal("the server", await requesting.RequesterOf(asked)("").WaitAsync(Patience, Cancelled));
        Assert.Equal(
            "the client",
            await commanding.CommandOf(commanded, ServiceLink.Handle)("").WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Registers_before_and_after_offer()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var client = ClientOf(link);

        greeter.On(GreeterProcedures.SayHello, (request, response) =>
        {
            return response.Answer($"Hello, {request.Payload}!");
        });
        greeter.Offer(link.Server);
        greeter.On(GreeterProcedures.Login, (_, response) =>
        {
            return response.Answer("in");
        });

        Assert.Equal("Hello, Bead!", await client.RequesterOf(GreeterProcedures.SayHello)("Bead").WaitAsync(Patience, Cancelled));
        Assert.Equal("in", await client.RequesterOf(GreeterProcedures.Login)("ada").WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Refuses_on_twice_offered_or_not()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var other = new RequestProcedure<GreeterProcedures, string, string, NoFailure>(
            GreeterProcedures.Login.Procedure,
            GreeterProcedures.Login.Bindings);

        greeter.On(GreeterProcedures.Shout, (_, response) =>
        {
            return Answered(response);
        });
        Assert.Throws<ArgumentException>(() =>
        {
            greeter.On(GreeterProcedures.Shout, (_, response) =>
            {
                return Answered(response);
            });
        });

        greeter.Offer(link.Server);
        greeter.On(GreeterProcedures.Login, (_, response) =>
        {
            return Answered(response);
        });
        Assert.Throws<ArgumentException>(() =>
        {
            greeter.On(GreeterProcedures.Login, (_, response) =>
            {
                return Answered(response);
            });
        });

        // * a descriptor the service does not hold, at an address it holds, is no procedure it
        // answers: a command, or another service's, does not compile
        Assert.Throws<ArgumentException>(() =>
        {
            greeter.On(other, (_, response) =>
            {
                return Answered(response);
            });
        });
    }

    [Fact]
    public async Task Accepts_a_cloned_descriptor_and_refuses_a_distinct_one_at_its_address_before_and_after_offer()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var otherHello = new RequestProcedure<GreeterProcedures, string, string, SayHelloFailure>(
            GreeterProcedures.SayHello.Procedure, GreeterProcedures.SayHello.Bindings);
        var otherNews = new RequestProcedure<GreeterProcedures, string, string, string, NoFailure>(
            GreeterProcedures.News.Procedure, GreeterProcedures.News.Bindings);
        var otherClock = new CommandProcedure<GreeterProcedures, string, string, NoFailure>(
            GreeterProcedures.Clock.Procedure, GreeterProcedures.Clock.Bindings);

        foreach (var offered in new[] { false, true })
        {
            if (offered)
            {
                greeter.Offer(link.Server);
            }

            Assert.Throws<ArgumentException>(() =>
            {
                greeter.On(otherHello, (request, response) =>
                {
                    return response.Answer(request.Payload);
                });
            });
            Assert.Throws<ArgumentException>(() =>
            {
                greeter.On(otherNews, (request, response) =>
                {
                    return response.Answer(request.Payload);
                });
            });
            Assert.Throws<ArgumentException>(() =>
            {
                return greeter.CommandOf(otherClock, ServiceLink.Handle);
            });
            var sameClock = GreeterProcedures.Clock;

            Assert.NotNull(greeter.CommandOf(sameClock, ServiceLink.Handle));
        }

        var sameHello = GreeterProcedures.SayHello;
        var sameNews = GreeterProcedures.News;

        greeter.On(sameHello, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        greeter.On(sameNews, (request, response) =>
        {
            return response.Answer(request.Payload);
        });

        var client = ClientOf(link);

        Assert.Equal("hello", await client.RequesterOf(sameHello)("hello").WaitAsync(Patience, Cancelled));
        Assert.Equal("news", await client.RequesterOf(sameNews)("news").WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Refuses_a_second_offer()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();

        greeter.Offer(link.Server);

        Assert.Throws<InvalidOperationException>(() =>
        {
            greeter.Offer(link.Server);
        });
    }

    [Fact]
    public async Task Makes_each_command_s_requester_once_as_it_is_offered_and_refuses_one_called_before()
    {
        await using var link = await ServiceLink.Open();
        var server = new InterceptedServer(link.Server);
        var greeter = GreeterOf();
        var client = ClientOf(link);
        var clock = greeter.CommandOf(GreeterProcedures.Clock, ServiceLink.Handle);

        client.On(GreeterProcedures.Clock, (request, response) =>
        {
            return response.Answer($"noon, {request.Payload}");
        });

        Assert.Throws<InvalidOperationException>(() =>
        {
            _ = clock("now");
        });
        Assert.Empty(server.Intercepted.Declared);

        greeter.Offer(server);

        foreach (var asked in new[] { "now", "again" })
        {
            Assert.Equal(
                $"noon, {asked}",
                await greeter.CommandOf(GreeterProcedures.Clock, ServiceLink.Handle)(asked).WaitAsync(Patience, Cancelled));
        }

        Assert.Equal(["requester clock", "requester guarded"], server.Intercepted.Declared.Order(StringComparer.Ordinal));
    }

    [Fact]
    public async Task Notifies_nothing_before_it_is_offered_and_resolves()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var client = ClientOf(link);
        var heard = new List<string>();
        var first = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var news = greeter.NotifierOf(GreeterProcedures.News);

        await news("before").WaitAsync(Patience, Cancelled);

        greeter.On(GreeterProcedures.News, async (_, response) =>
        {
            await response.RegisterNotification();
            await response.Answer("subscribed");
        });
        greeter.Offer(link.Server);

        await using var registration = await client.NotificationOf(GreeterProcedures.News).Register("subscribe", (notification) =>
        {
            lock (heard)
            {
                heard.Add(notification);
            }

            first.TrySetResult();

            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);

        await news("after").WaitAsync(Patience, Cancelled);
        await first.Task.WaitAsync(Patience, Cancelled);

        // * every notification heard, collected: the one after its offer, once, none before
        lock (heard)
        {
            Assert.Equal(["after"], heard);
        }
    }

    [Fact]
    public async Task Gives_one_notifier_for_each_procedure_that_notifies_and_refuses_a_procedure_its_service_lacks()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var other = new RequestProcedure<GreeterProcedures, string, string, string, NoFailure>(
            GreeterProcedures.News.Procedure,
            GreeterProcedures.News.Bindings);

        // * one for news, the one procedure that notifies, given before the offer as after it; a
        // procedure that does not notify has no notifier, which does not compile
        Notifier<string> news = greeter.NotifierOf(GreeterProcedures.News);

        Assert.NotNull(news);
        Assert.Throws<ArgumentException>(() =>
        {
            return greeter.NotifierOf(other);
        });

        greeter.Offer(link.Server);

        Assert.NotNull(greeter.NotifierOf(GreeterProcedures.News));
        Assert.Throws<ArgumentException>(() =>
        {
            return greeter.NotifierOf(other);
        });
    }

    [Fact]
    public async Task Lists_the_procedures_without_a_resolver_which_the_router_answers_PROCEDURE_UNKNOWN()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var client = ClientOf(link);

        greeter.On(GreeterProcedures.SayHello, (_, response) =>
        {
            return response.Answer("hi");
        });
        greeter.Offer(link.Server);

        Assert.Equal(
            ["login", "news", "shout", "whoami"],
            greeter.ProceduresWithoutResolver().Select((procedure) =>
            {
                return procedure.ProcedureName;
            }).Order(StringComparer.Ordinal));
        Assert.Equal((ushort)ProtocolCode.ProcedureUnknown, await CodeOf(client.RequesterOf(GreeterProcedures.Login)("ada")));
    }

    [Fact]
    public async Task Declares_each_resolver_and_requester_once_to_a_registry()
    {
        await using var link = await ServiceLink.Open();
        var server = new InterceptedServer(link.Server);
        var greeter = GreeterOf();

        greeter.On(GreeterProcedures.SayHello, (_, response) =>
        {
            return response.Answer("hi");
        });
        greeter.On(GreeterProcedures.News, (_, response) =>
        {
            return response.Answer("subscribed");
        });
        greeter.Offer(server);
        greeter.On(GreeterProcedures.Login, (_, response) =>
        {
            return response.Answer("in");
        });

        await Record.ExceptionAsync(() =>
        {
            return greeter.CommandOf(GreeterProcedures.Clock, ServiceLink.Handle)("now", new CommandOptions { Timeout = TimeSpan.FromMilliseconds(50) }).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(
            ["requester clock", "requester guarded", "resolver login", "resolver news", "resolver sayHello"],
            server.Intercepted.Declared.Order(StringComparer.Ordinal));
    }

    [Fact]
    public async Task Answers_PAYLOAD_UNDECODABLE_to_a_request_that_leaves_a_required_field_unset_before_its_resolver()
    {
        await using var link = await ServiceLink.Open();
        var server = new ServiceServer<RequiredProcedures>([RequiredProcedures.Echo]);
        var client = new ServiceClient<RequiredProcedures>([RequiredProcedures.RawEcho], link.Client);
        var resolved = new List<Probe>();

        server.On(RequiredProcedures.Echo, (request, response) =>
        {
            resolved.Add(request.Payload);

            return response.Answer(request.Payload);
        });
        server.Offer(link.Server);

        // * a peer of no such codec sends what the codec refuses to read (spec 17.9.7)
        Assert.Equal((ushort)ProtocolCode.PayloadUndecodable, await CodeOf(client.RequesterOf(RequiredProcedures.RawEcho)(RequiredProcedures.Unset.ToByteArray())));
        Assert.Empty(resolved);
        Assert.Empty(link.Reported);
    }

    [Fact]
    public async Task Answers_PROCEDURE_FAILED_to_a_result_that_leaves_a_required_field_unset_and_reports_it()
    {
        await using var link = await ServiceLink.Open();
        var server = new ServiceServer<RequiredProcedures>([RequiredProcedures.Echo]);
        var client = new ServiceClient<RequiredProcedures>([RequiredProcedures.Echo], link.Client);

        server.On(RequiredProcedures.Echo, (_, response) =>
        {
            return response.Answer(RequiredProcedures.Unset);
        });
        server.Offer(link.Server);

        Assert.Equal((ushort)ProtocolCode.ProcedureFailed, await CodeOf(client.RequesterOf(RequiredProcedures.Echo)(new Probe())));

        // * reported in the codec's words, its writer's (spec 17.2, item 5)
        var reported = await link.FirstReported.WaitAsync(Patience, Cancelled);

        Assert.IsType<FormatException>(reported);
        Assert.Equal(RequiredProcedures.Reason, reported.Message);
        Assert.Equal(RequiredProcedures.Words, reported.InnerException?.Message);
        Assert.Single(link.Reported);
    }

    [Fact]
    public async Task Answers_PAYLOAD_INVALID_with_its_violations_to_a_request_its_rules_refuse_before_its_resolver()
    {
        await using var link = await ServiceLink.Open();
        var server = new ServiceServer<CheckedProcedures>(CheckedProcedures.All);
        var client = new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client);
        var seen = new List<string>();

        server.On(CheckedProcedures.Echo, (request, response) =>
        {
            seen.Add(request.Payload);

            return response.Answer(request.Payload);
        });
        server.Offer(link.Server);

        Assert.Equal("hi", await client.RequesterOf(CheckedProcedures.Echo)("hi").WaitAsync(Patience, Cancelled));

        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return client.RequesterOf(CheckedProcedures.Echo)("").WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(((ushort)ProtocolCode.PayloadInvalid, FailureScope.Protocol), (refused.Code, refused.Scope));
        Assert.Equal(FailureOrigin.Peer, refused.Origin);
        Assert.Equal(CheckedProcedures.Detail, refused.Detail);

        var violations = Violations.Of(refused.Failure);
        var violation = Assert.Single(violations.Violations);

        Assert.Equal(
            ("string.min_len", "must be at least 1 characters", "{\"min_len\":\"1\"}", (long?)0),
            (violation.RuleId, violation.Message, violation.Bounds?.GetRawText(), violations.More));

        // * the protocol's answer, never its resolver's: nothing ran, nothing to report
        Assert.Equal(["hi"], seen);
        Assert.Empty(link.Reported);
    }

    [Fact]
    public async Task Answers_PROCEDURE_FAILED_to_a_validate_that_throws_and_reports_it()
    {
        await using var link = await ServiceLink.Open();
        var broken = new RequestProcedure<CheckedProcedures, string, string, NoFailure>(
            CheckedProcedures.Echo.Procedure,
            CheckedProcedures.BindingsOf((request, options) =>
            {
                if (request.Length == 0)
                {
                    throw new ArgumentOutOfRangeException(nameof(request), "a rule that cannot judge");
                }

                return CheckedProcedures.NotEmpty(request, options);
            }));
        var server = new ServiceServer<CheckedProcedures>([broken]);
        var client = new ServiceClient<CheckedProcedures>([broken], link.Client);
        var seen = new List<string>();

        server.On(broken, (request, response) =>
        {
            seen.Add(request.Payload);

            return response.Answer(request.Payload);
        });
        server.Offer(link.Server);

        // * one it judges goes as ever; one it fails to judge fails, its resolver never reached
        Assert.Equal("hi", await client.RequesterOf(broken)("hi").WaitAsync(Patience, Cancelled));
        Assert.Equal((ushort)ProtocolCode.ProcedureFailed, await CodeOf(client.RequesterOf(broken)("")));
        Assert.Equal(["hi"], seen);
        Assert.IsType<ArgumentOutOfRangeException>(await link.FirstReported.WaitAsync(Patience, Cancelled));
        Assert.Single(link.Reported);
    }

    [Fact]
    public async Task Validates_a_command_before_it_goes_when_its_options_say_so()
    {
        await using var link = await ServiceLink.Open();
        var validating = new ServiceServer<CheckedProcedures>(
            CheckedProcedures.All,
            new ServiceServerOptions<CheckedProcedures> { Admissions = new CheckedAdmissions(), Validates = true });
        var client = new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client);
        var heard = new List<string>();

        client.On(CheckedProcedures.Shout, (request, response) =>
        {
            heard.Add(request.Payload);

            return response.Answer(request.Payload.ToUpperInvariant());
        });
        validating.Offer(link.Server);

        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return validating.CommandOf(CheckedProcedures.Shout, ServiceLink.Handle)("").WaitAsync(Patience, Cancelled);
        });

        // * refused here, before it went: the client never heard it
        Assert.Equal((ushort)ProtocolCode.PayloadInvalid, refused.Code);
        Assert.Equal((FailureOrigin.Local, RouterSide.Server), (refused.Origin, refused.Side));
        Assert.Equal(CheckedProcedures.Detail, refused.Detail);
        Assert.Empty(heard);
        Assert.Equal("HI", await validating.CommandOf(CheckedProcedures.Shout, ServiceLink.Handle)("hi").WaitAsync(Patience, Cancelled));
        Assert.Equal(["hi"], heard);
    }

    // spec 18.2
    [Fact]
    public async Task Fails_a_command_whose_rule_throws_as_it_judges_with_that_throw_before_anything_goes()
    {
        await using var link = await ServiceLink.Open();
        var broken = new InvalidOperationException("this rule fails to judge, on purpose");
        var shout = new CommandProcedure<CheckedProcedures, string, string, NoFailure>(
            CheckedProcedures.Shout.Procedure,
            CheckedProcedures.BindingsOf((_, _) =>
            {
                throw broken;
            }));
        var validating = new ServiceServer<CheckedProcedures>(
            [shout],
            new ServiceServerOptions<CheckedProcedures> { Admissions = new CheckedAdmissions(), Validates = true });
        var client = new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client);
        var heard = new List<string>();
        var clientReports = new List<Exception>();

        link.Client.Router.Error += (reason) =>
        {
            clientReports.Add(reason);
        };
        client.On(CheckedProcedures.Shout, (request, response) =>
        {
            heard.Add(request.Payload);

            return response.Answer(request.Payload);
        });
        validating.Offer(link.Server);

        var thrown = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return validating.CommandOf(shout, ServiceLink.Handle)("hi").WaitAsync(Patience, Cancelled);
        });

        Assert.Same(broken, thrown);
        Assert.Empty(heard);
        Assert.Empty(link.Reported);
        Assert.Empty(clientReports);
    }

    // spec 18.2
    [Fact]
    public async Task Fails_a_command_whose_rule_panics_as_it_judges_with_that_panic_before_anything_goes()
    {
        await using var link = await ServiceLink.Open();
        var broken = new InvalidOperationException("this rule fails to judge, on purpose first");
        var shout = new CommandProcedure<CheckedProcedures, string, string, NoFailure>(
            CheckedProcedures.Shout.Procedure,
            CheckedProcedures.BindingsOf((_, _) =>
            {
                throw broken;
            }));
        var validating = new ServiceServer<CheckedProcedures>(
            [shout],
            new ServiceServerOptions<CheckedProcedures> { Admissions = new CheckedAdmissions(), Validates = true });
        var client = new ServiceClient<CheckedProcedures>(CheckedProcedures.All, link.Client);
        var heard = new List<string>();
        var sent = new List<EnvelopeKind>();

        client.On(CheckedProcedures.Shout, (request, response) =>
        {
            heard.Add(request.Payload);

            return response.Answer(request.Payload.ToUpperInvariant());
        });
        link.Server.Router.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Tx)
            {
                sent.Add(envelope.Header.Kind);
            }
        };
        validating.Offer(link.Server);

        var thrown = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return validating.CommandOf(shout, ServiceLink.Handle)("hi").WaitAsync(Patience, Cancelled);
        });

        // * its call fails with the rule's own throw, and nothing went: the client never heard it
        Assert.Same(broken, thrown);
        Assert.Empty(sent);
        Assert.Empty(heard);
    }

    [Fact]
    public async Task Offers_a_service_on_a_server_of_any_session_type()
    {
        await using var link = await ServiceLink.Open();
        await using var numbered = new Server<int>(new MemoryTransportServer());

        // a server of string sessions, and one of numbers, taken by one parameter with no type argument
        foreach (var offered in new IBeadServer[] { link.Server, numbered })
        {
            var greeter = GreeterOf();

            greeter.On(GreeterProcedures.SayHello, (request, response) =>
            {
                return response.Answer($"Hello, {request.Payload}!");
            });
            greeter.Offer(offered);
            Assert.Throws<InvalidOperationException>(() =>
            {
                greeter.Offer(offered);
            });
        }

        Assert.Equal("Hello, Bead!", await ClientOf(link).RequesterOf(GreeterProcedures.SayHello)("Bead").WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Refuses_a_command_called_before_its_service_is_offered_at_the_call()
    {
        await using var link = await ServiceLink.Open();
        var greeter = GreeterOf();
        var client = ClientOf(link);
        var clock = greeter.CommandOf(GreeterProcedures.Clock, ServiceLink.Handle);

        client.On(GreeterProcedures.Clock, (_, response) =>
        {
            return response.Answer("noon");
        });

        // * thrown at the call, never by its task
        var refused = Assert.Throws<InvalidOperationException>(() =>
        {
            _ = clock("now");
        });

        Assert.Equal("clock is a command of a service not offered yet: its requester is made as the service is offered", refused.Message);

        greeter.Offer(link.Server);

        // what was given before the offer works after it
        Assert.Equal("noon", await clock("now").WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Sends_one_connection_a_command_and_a_notification_by_to()
    {
        await using var room = await OpenRoom.Open();
        var timeout = new CommandOptions { Timeout = TimeSpan.FromSeconds(1) };

        Assert.Equal("bob", await room.AskNameOf(room.Bob)("who?", timeout).WaitAsync(Patience, Cancelled));
        Assert.Equal(["bob"], await room.Reached(room.NotifierOf(Recipients.To(room.Bob))));
    }

    [Fact]
    public async Task Notifies_by_to_every_session_the_connection_holds_and_no_other_connection()
    {
        var procedures = RoomProcedures.Of([]);
        var address = procedures.Join.Procedure.Address;
        var transport = new MemoryTransportServer();
        await using var server = new Server<string>(transport, new ServerOptions
        {
            Credentials = new Credentials
            {
                Verify = (request, _) =>
                {
                    var carried = request.Carried;
                    return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession { Id = carried });
                },
            },
        });
        var room = new ServiceServer<RoomProcedures>(procedures.All);
        var handles = new ConcurrentQueue<string>();

        // each as its peer, its call and what it said
        var heard = new ConcurrentQueue<string>();
        var answered = new ConcurrentQueue<uint>();

        room.On(procedures.Join, (request, response) =>
        {
            handles.Enqueue(request.ConnectionHandle);

            return response.Answer("joined");
        });
        room.Offer(server);
        await transport.Start();

        // two peers, each subscribed in its connection's session and in ada's, whom it presents: a
        // Bead client subscribes in its connection's alone
        await using var first = new MemoryTransportClient();
        await using var second = new MemoryTransportClient();

        foreach (var (peer, client) in new[] { first, second }.Index())
        {
            client.Message += (message) =>
            {
                var envelope = EnvelopeCodec.ReadEnvelope(message.Bytes.Span, new EnvelopeReadOptions { Side = RouterSide.Client });

                if (envelope?.Header.Kind == EnvelopeKind.Notification)
                {
                    heard.Enqueue($"{peer} {envelope.Header.CallId} {PayloadCodecs.Text.Decode(envelope.Payload)}");
                }
                else if (envelope?.Header.Kind == EnvelopeKind.Result)
                {
                    answered.Enqueue(envelope.Header.CallId);
                }
            };
            await client.Connect(new MemoryTransportClientConnectOptions { Server = transport });

            foreach (var (callId, carried) in new (uint, string?)[] { (1, null), (3, "ada") })
            {
                var subscribing = new Envelope
                {
                    Header = new RequestHeader
                    {
                        CallId = callId,
                        Credential = carried is null ? null : Credential.Elsewhere(),
                        OpensSubscription = true,
                        ProcedureId = address.ProcedureId,
                        ServiceId = address.ServiceId,
                    },
                };

                await client.Send(new TransportMessage(EnvelopeCodec.WriteEnvelope(subscribing), false) { Credential = carried });
            }

            // one peer after the other: resolvers run on the pool, and the first handle is to be the
            // first peer's
            await BrokerPair.Until(() =>
            {
                return answered.Count == 2 * (peer + 1);
            }, "each subscription is answered");
        }

        Assert.True(handles.TryPeek(out var handle));
        await room.NotifierOf(procedures.Join, Recipients.To(handle))("one").WaitAsync(Patience, Cancelled);
        await room.NotifierOf(procedures.Join)("last").WaitAsync(Patience, Cancelled);
        await BrokerPair.Until(() =>
        {
            return heard.Count == 6;
        }, "each subscription hears what is said last");

        Assert.Equal(["0 1 last", "0 1 one", "0 3 last", "0 3 one", "1 1 last", "1 3 last"], heard.Order(StringComparer.Ordinal));
    }

    [Fact]
    public async Task Notifies_each_connection_of_a_list_once_one_given_twice_among_them_and_nobody_for_an_empty_list()
    {
        await using var room = await OpenRoom.Open();

        Assert.Equal(["ada", "eve"], await room.Reached(room.NotifierOf(Recipients.ToEach([room.Eve, room.Ada, room.Eve]))));

        // * whatever enumerates
        Assert.Equal(["ada"], await room.Reached(room.NotifierOf(Recipients.ToEach(new HashSet<string> { room.Ada }))));
        Assert.Empty(await room.Reached(room.NotifierOf(Recipients.ToEach([]))));
    }

    [Fact]
    public async Task Reads_a_list_of_connections_as_it_is_given_never_as_it_grows_after()
    {
        await using var room = await OpenRoom.Open();
        var joined = new List<string> { room.Ada };
        var notify = room.NotifierOf(Recipients.ToEach(joined));

        joined.Add(room.Bob);

        Assert.Equal(["ada"], await room.Reached(notify));
    }

    [Fact]
    public async Task Notifies_every_connection_but_the_one_toOthers_names()
    {
        await using var room = await OpenRoom.Open();

        Assert.Equal(["ada", "eve"], await room.Reached(room.NotifierOf(Recipients.ToOthers(room.Bob))));
    }

    [Fact]
    public async Task Passes_over_a_handle_no_connection_has_and_fails_a_command_to_it()
    {
        await using var room = await OpenRoom.Open();

        Assert.Empty(await room.Reached(room.NotifierOf(Recipients.To(Nobody))));
        Assert.Equal(["ada"], await room.Reached(room.NotifierOf(Recipients.ToEach([Nobody, room.Ada]))));
        Assert.Equal(["ada", "bob", "eve"], await room.Reached(room.NotifierOf(Recipients.ToOthers(Nobody))));

        var failed = await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return room.AskNameOf(Nobody)("who?").WaitAsync(Patience, Cancelled);
        });

        Assert.EndsWith("is not an open connection", failed.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Keeps_by_the_filter_among_the_connections_each_helper_names()
    {
        await using var room = await OpenRoom.Open();
        var ada = room.Ada;
        var options = new NotifyOptions
        {
            Filter = (subscriber) =>
            {
                return subscriber.ConnectionHandle != ada;
            },
        };

        Assert.Equal(["bob", "eve"], await room.Reached(room.NotifierOf(), options));
        Assert.Empty(await room.Reached(room.NotifierOf(Recipients.To(ada)), options));
        Assert.Equal(["bob"], await room.Reached(room.NotifierOf(Recipients.ToEach([ada, room.Bob])), options));
        Assert.Equal(["eve"], await room.Reached(room.NotifierOf(Recipients.ToOthers(room.Bob)), options));
    }

    [Fact]
    public async Task Encodes_a_notification_once_for_the_connections_of_a_list()
    {
        await using var room = await OpenRoom.Open();

        Assert.Equal(["ada", "bob", "eve"], await room.Reached(room.NotifierOf(Recipients.ToEach([room.Ada, room.Bob, room.Eve]))));
        Assert.Equal(["hi", "last"], room.Encoded);
    }

    [Fact]
    public async Task Reaches_nobody_through_what_to_gave_once_its_connection_closed_and_fails_its_command()
    {
        await using var room = await OpenRoom.Open();
        var askName = room.AskNameOf(room.Bob);
        var notify = room.NotifierOf(Recipients.To(room.Bob));

        await room.Leave("bob");

        Assert.Empty(await room.Reached(notify));

        var failed = await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return askName("who?").WaitAsync(Patience, Cancelled);
        });

        Assert.EndsWith("is not an open connection", failed.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Refuses_a_null_handle_as_a_helper_is_called_and_a_null_in_its_list()
    {
        // * refused as the helper is called, its service offered or not
        var service = UnofferedInterop();

        Assert.Throws<ArgumentNullException>(() =>
        {
            return service.To(null!);
        });
        Assert.Throws<ArgumentNullException>(() =>
        {
            return service.ToOthers(null!);
        });
        Assert.Throws<ArgumentNullException>(() =>
        {
            return service.ToEach(null!);
        });

        var refused = Assert.Throws<ArgumentException>(() =>
        {
            return service.ToEach([Nobody, null!]);
        });

        Assert.StartsWith("a list of connections' handles holds a null", refused.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Fakes_what_a_service_sends_by_its_delegates()
    {
        // what a resolver would do with what it is given
        static async Task<string?> Greet(InteropOutbound outbound)
        {
            var name = (await outbound.To(Nobody).Command.Clock(JsonOf("who?"))).GetString();

            await outbound.Notify.Ticks(JsonOf($"{name} is here"));
            await outbound.ToEach([Nobody]).Notify.Ticks(JsonOf("welcome"));
            await outbound.ToOthers(Nobody).Notify.Ticks(JsonOf("say hello"));

            return name;
        }

        var sent = new List<string>();

        InteropNotifiers NotifyOf(string whom)
        {
            return new InteropNotifiers
            {
                Ticks = (notification, _) =>
                {
                    sent.Add($"{whom}: {notification.GetString()}");

                    return Task.CompletedTask;
                },
            };
        }

        var fake = new InteropOutbound
        {
            Notify = NotifyOf("all"),
            To = (connectionHandle) =>
            {
                return new ServiceConnection<InteropCommands, InteropNotifiers>
                {
                    Command = new InteropCommands
                    {
                        Clock = (_, _) =>
                        {
                            return Task.FromResult(JsonOf("Ada"));
                        },
                    },
                    Notify = NotifyOf(connectionHandle),
                };
            },
            ToEach = (connectionHandles) =>
            {
                return new ServiceConnections<InteropNotifiers> { Notify = NotifyOf(string.Join(' ', connectionHandles)) };
            },
            ToOthers = (connectionHandle) =>
            {
                return new ServiceConnections<InteropNotifiers> { Notify = NotifyOf($"not {connectionHandle}") };
            },
        };

        Assert.Equal("Ada", await Greet(fake));
        Assert.Equal(["all: Ada is here", $"{Nobody}: welcome", $"not {Nobody}: say hello"], sent);

        // * a service's server gives what the fake stands for; this one is not offered
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return Greet(UnofferedInterop().Outbound);
        });
    }
}
