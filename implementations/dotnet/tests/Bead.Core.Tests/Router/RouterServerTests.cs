using System.Globalization;
using System.Text;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>
/// <see cref="RouterServer"/>, over a scripted transport of several connections, on one scheduler a
/// test waits on: what a connection asks and the server answers, its commands, its notifications
/// and the places its subscriptions hold, as the TypeScript side's router-server tests show them.
/// This side keeps its subscriptions to itself, where the TypeScript side lists them: a test sees
/// one by the notification that reaches it. What <c>spec/conversations.json</c> pins,
/// <see cref="ConversationsTests"/> plays.
/// </summary>
public sealed partial class RouterServerTests : IDisposable
{
    [Fact]
    public async Task A_server_transport_s_default_close_returns_false_without_sending_or_telling_a_close()
    {
        var bare = new BareTransport();
        IRouterServerTransport transport = bare;
        var closed = false;

        transport.Close += (_, _) =>
        {
            closed = true;
        };
        Assert.False(await transport.CloseConnection(First).WaitAsync(Patience, Cancelled));
        Assert.False(closed);
        Assert.Empty(bare.Sent);
    }

    private sealed class BareTransport : IRouterServerTransport
    {
        public TimeProvider Clock { get; } = TimeProvider.System;

        public List<TransportMessage> Sent { get; } = [];

        public event Action<string>? Connection
        {
            add { }
            remove { }
        }

        public event Action<TransportMessage, string>? Message
        {
            add { }
            remove { }
        }

        public event Action<bool, string>? Close
        {
            add { }
            remove { }
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            Sent.Add(message);
            return Task.CompletedTask;
        }

        public void Pause(string connectionHandle)
        {
        }

        public void Resume(string connectionHandle)
        {
        }
    }

    [Fact]
    public async Task Ask_answer_subscribe_notify_unsubscribe_and_command_each_other_over_the_wire()
    {
        await using var transport = new Bead.Transport.WebSockets.WebSocketTransportServer();
        var loop = new SerialScheduler();
        var token = SessionToken.FromBytes(Enumerable.Repeat((byte)7, 16).ToArray());
        using var server = new RouterServer(transport, new RouterServerOptions
        {
            SessionTokenOf = (_) => { return token; },
            Scheduler = loop,
            ResolverScheduler = loop,
        });
        await using var client = new Bead.Transport.WebSockets.WebSocketClient();
        var services = new ServiceManager(server);
        var reports = new System.Collections.Concurrent.ConcurrentQueue<Exception>();
        var traces = new System.Collections.Concurrent.ConcurrentQueue<(DebugDirection Direction, EnvelopeKind Kind, uint CallId, CredentialScheme? Scheme)>();
        var heard = System.Threading.Channels.Channel.CreateUnbounded<string>();
        var dropped = new TaskCompletionSource<Procedure>(TaskCreationOptions.RunContinuationsAsynchronously);
        var closed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var asked = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var firstSent = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var unsubscribed = new System.Collections.Concurrent.ConcurrentQueue<string>();
        var ping = Echo with { ProcedureId = 40, ProcedureName = "ping" };
        INotificationResolver<string>? news = null;

        server.Error += (reason, _) => { reports.Enqueue(reason); };
        client.Router.Error += reports.Enqueue;
        transport.Error += (reason, _) => { reports.Enqueue(reason); };
        transport.Close += (_, _) => { closed.TrySetResult(); };
        client.Router.Debug += (direction, envelope) =>
        {
            var credential = envelope.Header switch
            {
                RequestHeader request => request.Credential,
                ResultHeader result => result.Credential,
                FailureHeader failure => failure.Credential,
                _ => null,
            };
            traces.Enqueue((direction, envelope.Header.Kind, envelope.Header.CallId, credential?.Scheme));
        };
        services.GetRequestResolver(Echo, new RequestResolverDependencies<string, string> { Serializer = Text })((request, response) =>
        {
            asked.TrySetResult(request.ConnectionHandle);
            return response.Answer(request.Payload.ToUpperInvariant());
        });
        news = services.GetNotificationResolver(News, new NotificationResolverDependencies<string, string, string> { Serializer = Text })(async (_, response) =>
        {
            await response.Answer((await response.RegisterNotification()).ToString(CultureInfo.InvariantCulture));
            await news!.Notify("first");
            firstSent.TrySetResult();
        });
        services.GetRequestResolver(UnsubscribeProcedure, new RequestResolverDependencies<string, string> { Serializer = Text })(async (request, response) =>
        {
            var id = uint.Parse(request.Payload, CultureInfo.InvariantCulture);
            var removed = await server.Unsubscribe(new CallAddress(id, request.ConnectionHandle));
            await response.Answer(removed.ToString(CultureInfo.InvariantCulture));
        });
        client.Services.GetCommandResolver(ping, new RequestResolverDependencies<string, string> { Serializer = Text })((_, response) => { return response.Answer("pong"); });

        var bound = await transport.Start(new TransportServerStartOptions { Address = "127.0.0.1", FindOpenPort = true, CancellationToken = Cancelled });
        await client.Connect(new Bead.Transport.WebSockets.WebSocketTransportClientConnectOptions { Host = "127.0.0.1", Port = bound.Port, CancellationToken = Cancelled });
        Assert.Equal("HI", await client.Services.GetRequest(Echo, new RequestDependencies<string, string> { Serializer = Text })("hi").WaitAsync(Patience, Cancelled));
        Assert.Equal(token, client.Router.SessionToken);

        var unsubscribe = client.Services.GetRequest(UnsubscribeProcedure, new RequestDependencies<string, string> { Serializer = Text });
        var notification = client.Services.GetNotification(News, new NotificationDependencies<string, string, string>
        {
            Serializer = Text,
            Unsubscribe = async (id, response) =>
            {
                unsubscribed.Enqueue($"{id} {response} {await unsubscribe(id.ToString(CultureInfo.InvariantCulture))}");
            },
        });
        var registration = await notification.Register("subscribe", (payload) =>
        {
            Assert.True(heard.Writer.TryWrite(payload));
            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);

        await firstSent.Task.WaitAsync(Patience, Cancelled);
        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        Assert.Equal("first", await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled));
        Assert.Equal("flash", await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled));
        Assert.Equal("pong", await services.GetCommand(ping, new RequestDependencies<string, string> { Serializer = Text }).To(await asked.Task.WaitAsync(Patience, Cancelled))("ping").WaitAsync(Patience, Cancelled));
        await registration.Unregister().WaitAsync(Patience, Cancelled);
        Assert.Equal(["3 3 True"], unsubscribed);
        Assert.Equal(0, (await server.Gauges().WaitAsync(Patience, Cancelled)).Counts["notifiedSubscriptions"]);
        Assert.Contains((DebugDirection.Rx, EnvelopeKind.Request, 2u, (CredentialScheme?)null), traces);
        Assert.Equal([(DebugDirection.Rx, EnvelopeKind.Result, 1u, (CredentialScheme?)CredentialScheme.Opaque)], traces.Where((entry) => { return entry.Scheme is not null; }));

        client.Services.Dropped += (procedure, _) => { dropped.TrySetResult(procedure); };
        await notification.Register("subscribe", (_) => { return Task.CompletedTask; }).WaitAsync(Patience, Cancelled);
        Assert.Equal(1, (await server.Gauges().WaitAsync(Patience, Cancelled)).Counts["notifiedSubscriptions"]);
        Assert.Contains((DebugDirection.Tx, EnvelopeKind.Request, 7u, (CredentialScheme?)null), traces);
        await client.Disconnect().WaitAsync(Patience, Cancelled);
        Assert.Equal(News, await dropped.Task.WaitAsync(Patience, Cancelled));
        await closed.Task.WaitAsync(Patience, Cancelled);
        await loop.WhenIdle().WaitAsync(Patience, Cancelled);
        Assert.Equal(0, (await server.Gauges().WaitAsync(Patience, Cancelled)).Counts["notifiedSubscriptions"]);
        Assert.Empty(reports);
    }

    [Fact]
    public async Task A_listener_s_panic_is_reported_and_the_transport_goes_on()
    {
        await using var link = await ServiceLink.Open();
        var broken = new InvalidOperationException("this listener breaks, on purpose");
        var reported = new TaskCompletionSource<(Exception Reason, string? ConnectionHandle)>(TaskCreationOptions.RunContinuationsAsynchronously);

        link.Server.Services.GetRequestResolver(Echo, new RequestResolverDependencies<string, string> { Serializer = Text })((request, response) =>
        {
            return response.Answer(request.Payload);
        });
        link.Transport.Message += (_, _) => { throw broken; };
        link.Transport.Error += (reason, connectionHandle) =>
        {
            reported.TrySetResult((reason, connectionHandle));
        };

        Assert.Equal("hi", await link.Client.Services.GetRequest(Echo, new RequestDependencies<string, string> { Serializer = Text })("hi").WaitAsync(Patience, Cancelled));

        var failure = await reported.Task.WaitAsync(Patience, Cancelled);

        Assert.Same(broken, failure.Reason);
        Assert.Equal(ServiceLink.Handle, failure.ConnectionHandle);
        Assert.Empty(link.Reported);
    }

    [Fact]
    public async Task A_token_provider_that_panics_fails_only_its_answer_and_the_next_answer_can_announce()
    {
        var called = false;

        Start(new RouterServerOptions
        {
            SessionTokenOf = (_) =>
            {
                if (!called)
                {
                    called = true;

                    throw new InvalidOperationException("no session");
                }

                return Token;
            },
        });
        EchoOf((request, response) =>
        {
            return response.Answer($"{request.Payload}!");
        });
        Deliver(First, RequestOf(1, payload: "hi"));
        await Settle();

        Assert.Empty(_transport.Sent);
        Assert.Single(_errors);

        Deliver(First, RequestOf(3, payload: "ho"));
        await Settle();

        var envelope = Assert.Single(_transport.Sent).Envelope;
        var header = Assert.IsType<ResultHeader>(envelope.Header);

        Assert.Equal(3u, header.CallId);
        Assert.Equal(Credential.Opaque(Token), header.Credential);
        Assert.Equal("ho!", Encoding.UTF8.GetString(envelope.Payload.Span));
    }

    [Fact]
    public async Task A_request_its_transport_tells_once_its_router_is_disposed_reaches_no_resolver()
    {
        Start();
        var resolved = 0;

        Router.RegisterResolver(new RawResolver(Echo, (_) =>
        {
            resolved += 1;

            return Task.CompletedTask;
        }));
        Router.Dispose();
        Deliver(First, RequestOf(1, payload: "hi"));
        await Settle();

        Assert.Equal(0, resolved);
        Assert.Empty(_transport.Sent);
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task A_session_provider_s_error_or_panic_is_reported_and_refuses_only_its_call()
    {
        foreach (var throws in new[] { false, true })
        {
            Start(new RouterServerOptions
            {
                SessionOf = (request, _) =>
                {
                    if (request.Header.CallId == 1)
                    {
                        if (throws)
                        {
                            throw new InvalidOperationException("the session provider failed");
                        }

                        return ValueTask.FromException<CallSession?>(new InvalidOperationException("the session provider failed"));
                    }

                    return ValueTask.FromResult<CallSession?>(null);
                },
            });
            var admitted = new List<uint>();

            Services.GetRequestResolver(Echo, new RequestResolverDependencies<string, string>
            {
                Serializer = Text,
                BeforeRequest = new BeforeRequest((request) =>
                {
                    admitted.Add(request.Header.CallId);

                    return true;
                }),
            })((_request, response) =>
            {
                return response.Answer("ok");
            });
            Deliver(First, RequestOf(1));
            Deliver(First, RequestOf(3));
            await Settle();

            Assert.Equal([3u], admitted);
            Assert.Equal("", _transport.Sent[0].Envelope.Failure?.Detail);
            Assert.Equal(["first failure 1 ProcedureFailed", "first result 3 ok"], SentSince());
            Assert.Equal(["the session provider failed first"], Reported());
            Assert.Equal(0, (await Router.Gauges()).Counts["answeringCalls"]);
            Router.Dispose();
            _errors.Clear();
        }
    }
    // constants

    private const string First = "type=WS;ip=127.0.0.1;port=50001;ordinal=1";
    private const string Second = "type=WS;ip=127.0.0.1;port=50002;ordinal=1";
    private const string Third = "type=WS;ip=127.0.0.1;port=50003;ordinal=1";

    // what a test notifies to see who is subscribed
    private const string Probe = "probe";

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private static readonly SessionToken Token = SessionToken.FromBytes(Enumerable.Repeat((byte)7, SessionToken.Bytes).ToArray());

    private static readonly SessionToken OtherToken = SessionToken.FromBytes(Enumerable.Repeat((byte)8, SessionToken.Bytes).ToArray());

    private static readonly Procedure Echo = new() { ServiceId = 2, ProcedureId = 1, ProcedureName = "echo", ServiceRevision = 3 };

    private static readonly Procedure News = new() { ServiceId = 2, ProcedureId = 5, ProcedureName = "news", ServiceRevision = 3 };

    private static readonly Procedure UnsubscribeProcedure = new() { ServiceId = 2, ProcedureId = 6, ProcedureName = "unsubscribe", ServiceRevision = 3 };

    private static readonly Procedure Other = new() { ServiceId = 2, ProcedureId = 7, ProcedureName = "other", ServiceRevision = 3 };

    private static readonly TextPayloads Text = new();

    private readonly SerialScheduler _scheduler = new();
    private readonly FakeTimeProvider _time = new();
    private readonly ScriptedTransport _transport = new();
    private readonly TaskCompletionSource _released = new();
    private readonly List<(Exception Reason, string? ConnectionHandle)> _errors = [];
    private readonly List<string> _activity = [];
    private RouterServer? _router;
    private ServiceManager? _services;

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    private RouterServer Router
    {
        get
        {
            return _router!;
        }
    }

    private ServiceManager Services
    {
        get
        {
            return _services!;
        }
    }

    // a router on the test's scheduler, over a transport on the test's clock — or the clock its
    // options give — its errors and its activity recorded
    private void Start(RouterServerOptions? options = null)
    {
        _transport.Clock = options?.Clock ?? _time;
        _transport.Later = _scheduler.Post;
        _router = new RouterServer(
            _transport,
            (options ?? new RouterServerOptions()) with { ResolverScheduler = _scheduler, Scheduler = _scheduler });
        _services = new ServiceManager(_router);
        _router.Error += (reason, connectionHandle) =>
        {
            _errors.Add((reason, connectionHandle));
        };
        _router.Activity += (activity, connectionHandle) =>
        {
            _activity.Add($"{activity} {NameOf(connectionHandle)}");
        };
    }

    private async Task Settle()
    {
        for (var round = 0; round < 3; round += 1)
        {
            await _scheduler.WhenIdle().WaitAsync(Patience, Cancelled);
        }
    }

    private static string NameOf(string? connectionHandle)
    {
        return connectionHandle switch
        {
            First => "first",
            Second => "second",
            Third => "third",
            null => "no connection",
            _ => connectionHandle,
        };
    }

    // a failure's code: a protocol failure's name, an application failure's number
    private static string CodeOf(Failure failure)
    {
        return failure.Scope == FailureScope.Protocol
            ? ((ProtocolCode)failure.Code).ToString()
            : failure.Code.ToString(CultureInfo.InvariantCulture);
    }

    private static string TextOf(ReadOnlyMemory<byte> payload)
    {
        return Encoding.UTF8.GetString(payload.Span);
    }

    private static ReadOnlyMemory<byte> BytesOf(string text)
    {
        return Encoding.UTF8.GetBytes(text);
    }

    private void Deliver(string connectionHandle, Envelope envelope)
    {
        _transport.Deliver(connectionHandle, EnvelopeCodec.WriteEnvelope(envelope));
    }

    private static Envelope RequestOf(uint callId, Procedure? procedure = null, string payload = "")
    {
        var called = procedure ?? Echo;

        return new Envelope
        {
            Header = new RequestHeader { CallId = callId, ServiceId = called.ServiceId, ProcedureId = called.ProcedureId },
            Payload = BytesOf(payload),
        };
    }

    // a request that opens a subscription to `procedure`, news when none
    private static Envelope SubscribingOf(uint callId, string payload = "", Procedure? procedure = null)
    {
        var called = procedure ?? News;

        return new Envelope
        {
            Header = new RequestHeader
            {
                CallId = callId,
                ServiceId = called.ServiceId,
                ProcedureId = called.ProcedureId,
                OpensSubscription = true,
            },
            Payload = BytesOf(payload),
        };
    }

    // a request that opens a subscription to news, paced
    private static Envelope PacedOf(uint callId, string payload = "")
    {
        return new Envelope
        {
            Header = new RequestHeader
            {
                CallId = callId,
                ServiceId = News.ServiceId,
                ProcedureId = News.ProcedureId,
                OpensSubscription = true,
                Paced = true,
            },
            Payload = BytesOf(payload),
        };
    }

    // a credit of the notifications of the subscription `callId`, up to `creditEnd`
    private static Envelope PacedCreditOf(uint callId, long creditEnd)
    {
        return new Envelope { Header = new CreditHeader { CallId = callId, CreditEnd = creditEnd, Paced = true } };
    }

    private static Envelope Presenting(Envelope request, Credential credential)
    {
        return new Envelope { Header = (RequestHeader)request.Header with { Credential = credential }, Payload = request.Payload };
    }

    private static Envelope CancelOf(uint callId)
    {
        return new Envelope { Header = new CancelHeader { CallId = callId } };
    }

    private static Envelope ResultOf(uint callId, string payload = "")
    {
        return new Envelope { Header = new ResultHeader { CallId = callId }, Payload = BytesOf(payload) };
    }

    // a command of the server's to `connectionHandle`, of echo
    private static RouterRequest CommandOf(string connectionHandle, TimeSpan? timeout = null)
    {
        return new RouterRequest(
            Echo,
            new ResolvedRequestOptions { ConnectionHandle = connectionHandle, Timeout = timeout ?? TimeSpan.FromSeconds(1) });
    }

    private IRequestResolver EchoOf(RequestResolverCallback<string, string> callback)
    {
        return Services.GetRequestResolver(Echo, new RequestResolverDependencies<string, string> { Serializer = Text })(callback);
    }

    // the resolver of a notification's procedure, news when none
    private INotificationResolver<string> NotifierOf(NotificationResolverCallback<string, string> callback, Procedure? procedure = null)
    {
        return Services.GetNotificationResolver(
            procedure ?? News,
            new NotificationResolverDependencies<string, string, string> { Serializer = Text })(callback);
    }

    // a router whose news resolver subscribes first, then answers at once, but for a request of
    // `hold`, which waits for `_released`, then fails or answers as `outcome` says, or waits for its
    // cancel; on the first connection, the call that holds the place, then one answered meanwhile,
    // which waits for it
    private INotificationResolver<string> StartHolding(Outcome outcome)
    {
        Start();
        _transport.Open(First);

        var news = NotifierOf(async (request, response) =>
        {
            await response.RegisterNotification();

            if (request.Payload != "hold")
            {
                await response.Answer("ok");

                return;
            }

            if (outcome == Outcome.Cancel)
            {
                var stopped = new TaskCompletionSource();

                using var registration = request.Signal.Register(() =>
                {
                    stopped.SetResult();
                });

                await stopped.Task;

                throw new InvalidOperationException("stopped");
            }

            await _released.Task;
            await (outcome == Outcome.Fail ? response.Fail(Failure.OfApplication(1)) : response.Answer("held"));
        });

        Deliver(First, SubscribingOf(1, "hold"));
        Deliver(First, SubscribingOf(3, "subscribe"));

        return news;
    }

    // a router on two connections whose news resolver subscribes first, then answers, a request of
    // `hold` once `_released`
    private INotificationResolver<string> StartPaced(PacingLimits? pacing = null)
    {
        Start(new RouterServerOptions { Pacing = pacing });
        _transport.Open(First);
        _transport.Open(Second);

        return NotifierOf(async (request, response) =>
        {
            await response.RegisterNotification();

            if (request.Payload == "hold")
            {
                await _released.Task;
            }

            await response.Answer("ok");
        });
    }

    // what was sent since the last call: the connection, the kind, the call id, and a failure's
    // code or a payload's text
    private List<string> SentSince()
    {
        var sent = _transport.Sent.Select((entry) =>
        {
            var (connectionHandle, envelope) = entry;
            var name = NameOf(connectionHandle);
            var callId = envelope.Header.CallId;

            return envelope switch
            {
                { Failure: { } failure } => $"{name} failure {callId} {CodeOf(failure)}",
                { Header: ResultHeader } => $"{name} result {callId} {TextOf(envelope.Payload)}",
                { Header: NotificationHeader } => $"{name} notification {callId} {TextOf(envelope.Payload)}",
                { Header: RequestHeader } => $"{name} request {callId} {TextOf(envelope.Payload)}",
                _ => $"{name} {envelope.Kind.ToString().ToLowerInvariant()} {callId}",
            };
        }).ToList();

        _transport.Sent.Clear();

        return sent;
    }

    // each error reported: a failure's code or the message, and the connection
    private List<string> Reported()
    {
        return [.. _errors.Select((error) =>
        {
            var (reason, connectionHandle) = error;
            var what = reason is FailureException failure ? CodeOf(failure.Failure) : reason.Message;

            return $"{what} {NameOf(connectionHandle)}";
        })];
    }

    // the subscriptions to `procedure`, as the connection and call id a notification reaches; a
    // paced subscription out of credit queues it, and is not seen
    private async Task<List<string>> SubscribedTo(Procedure procedure)
    {
        await Settle();

        var mark = _transport.Sent.Count;

        await Router.Notify(BytesOf(Probe), new NotifyRequest { Procedure = procedure.Address }).WaitAsync(Patience, Cancelled);
        await Settle();

        var reached = _transport.Sent.Skip(mark).Select((entry) =>
        {
            Assert.Equal(Probe, TextOf(entry.Envelope.Payload));

            return $"{NameOf(entry.ConnectionHandle)} {entry.Envelope.Header.CallId}";
        }).Order(StringComparer.Ordinal).ToList();

        _transport.Sent.RemoveRange(mark, _transport.Sent.Count - mark);

        return reached;
    }

    // definition

    public void Dispose()
    {
        _router?.Dispose();
    }

    [Fact]
    public async Task Takes_this_package_s_transport_server()
    {
        await using var transport = new MemoryTransportServer();
        using var router = new RouterServer(transport);

        Assert.Same(transport, router.Transport);
        Assert.Equal(RouterSide.Server, router.Side);
        Assert.Equal(0, (await router.Gauges().WaitAsync(Patience, Cancelled)).Counts["notifiedSubscriptions"]);
    }

    [Fact]
    public async Task Runs_on_its_transport_s_clock_and_refuses_another()
    {
        Start();

        using var same = new RouterServer(_transport, new RouterServerOptions { Clock = _time });

        Assert.Equal((_time, _time), (Router.Clock, same.Clock));
        Assert.Equal(
            "a server's router runs on the clock of its transport, one of its own, and was given another, the platform's",
            Assert.Throws<ArgumentException>(() =>
            {
                return new RouterServer(_transport, new RouterServerOptions { Clock = TimeProvider.System });
            }).Message);

        // * a transport given none runs on the platform's, and refuses a router given another
        await using var memory = new MemoryTransportServer();

        Assert.Equal(
            "a server's router runs on the clock of its transport, the platform's, and was given another, one of its own",
            Assert.Throws<ArgumentException>(() =>
            {
                return new RouterServer(memory, new RouterServerOptions { Clock = _time });
            }).Message);
    }

    [Fact]
    public void Refuses_a_transport_that_names_no_clock_which_only_a_caller_past_its_types_can_give()
    {
        var refused = new[]
        {
            Assert.Throws<ArgumentException>(() =>
            {
                return new RouterServer(new ScriptedTransport { Clock = null! });
            }),
            Assert.Throws<ArgumentException>(() =>
            {
                return new RouterServer(
                    new ScriptedTransport { Clock = null! },
                    new RouterServerOptions { Clock = TimeProvider.System });
            }),
        };

        Assert.All(refused, (refusal) =>
        {
            Assert.Equal("a server's router runs on the clock of its transport, which names none", refusal.Message);
        });
    }

    [Fact]
    public async Task Go_to_the_resolver_registered_which_answers_on_their_call_id_announcing_the_session_once()
    {
        Start(new RouterServerOptions
        {
            SessionTokenOf = (connectionHandle) =>
            {
                return connectionHandle == First ? Token : null;
            },
        });
        EchoOf((request, response) =>
        {
            return response.Answer($"{request.Payload}!");
        });

        Deliver(First, RequestOf(31, payload: "hi"));
        Deliver(First, RequestOf(33, payload: "ho"));
        Deliver(Second, RequestOf(31, payload: "hu"));
        await Settle();

        Assert.Equal(
            [
                (First, new ResultHeader { CallId = 31, Credential = Token }, "hi!"),
                (First, new ResultHeader { CallId = 33 }, "ho!"),
                (Second, new ResultHeader { CallId = 31 }, "hu!"),
            ],
            _transport.Sent.Select((entry) =>
            {
                return (entry.ConnectionHandle, entry.Envelope.Header, TextOf(entry.Envelope.Payload));
            }));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Requests_are_asked_their_admission_once_on_their_header_before_their_payload_is_read(bool sequential)
    {
        var asked = new List<AdmissionRequest>();
        var decoded = new List<ReadOnlyMemory<byte>>();

        Start();
        Services.GetRequestResolver(Echo, new RequestResolverDependencies<string, string>
        {
            Serializer = new NonEmptyText(decoded.Add),
            BeforeRequest = new BeforeRequest((request) =>
            {
                asked.Add(request);
                return request.Header.CallId == 31;
            }),
        })((request, response) => { return response.Answer($"{request.Payload}!"); });

        if (sequential)
        {
            Deliver(First, RequestOf(31, payload: "hi"));
            await Settle();
            Deliver(First, RequestOf(33));
        }
        else
        {
            _scheduler.Post(() =>
            {
                Deliver(First, RequestOf(31, payload: "hi"));
                Deliver(First, RequestOf(33));
            });
        }
        await Settle();
        Assert.Equal([31u, 33u], asked.Select((request) => { return request.Header.CallId; }));
        Assert.Equal([First, First], asked.Select((request) => { return request.ConnectionHandle; }));
        Assert.Equal(["6869"], decoded.Select((bytes) => { return Convert.ToHexString(bytes.Span); }));
        string[] expected = sequential
            ? ["first result 31 hi!", "first failure 33 AccessDenied"]
            : ["first failure 33 AccessDenied", "first result 31 hi!"];

        Assert.Equal(expected, SentSince());
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task Refused_their_admission_never_reach_a_callback_which_would_subscribe_a_plain_request()
    {
        var reached = new List<string>();

        Start();
        Services.GetNotificationResolver(
            News,
            new NotificationResolverDependencies<string, string, string>
            {
                Serializer = Text,
                BeforeRequest = new BeforeRequest((_) =>
                {
                    return false;
                }),
            })(async (request, response) =>
            {
                reached.Add(request.Payload);
                await response.RegisterNotification();
                await response.Answer("ok");
            });

        Deliver(First, RequestOf(31, News, "hi"));
        await Settle();

        Assert.Empty(reached);
        Assert.Equal(["first failure 31 AccessDenied"], SentSince());
        Assert.Empty(_errors);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Requests_answered_after_their_connection_closed_send_nothing_so_the_handle_is_told_its_session_anew(bool openFirst)
    {
        var closed = new TaskCompletionSource();

        Start(new RouterServerOptions
        {
            SessionTokenOf = (_) =>
            {
                return Token;
            },
        });
        EchoOf(async (request, response) =>
        {
            if (request.Payload == "late")
            {
                await closed.Task;
            }

            await response.Answer($"{request.Payload}!");
        });

        if (openFirst)
        {
            _transport.Open(First);
        }

        Deliver(First, RequestOf(1, payload: "late"));
        await Settle();
        _transport.Closed(First);
        await Settle();
        closed.SetResult();
        await Settle();
        Assert.Empty(_transport.Sent);
        Deliver(First, RequestOf(3, payload: "again"));
        await Settle();

        Assert.Equal(
            [new ResultHeader { CallId = 3, Credential = Token }],
            _transport.Sent.Select((entry) =>
            {
                return entry.Envelope.Header;
            }));
        Assert.Equal("again!", Encoding.UTF8.GetString(Assert.Single(_transport.Sent).Envelope.Payload.Span));
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task Are_refused_when_nobody_answers_them_or_they_name_a_destination_this_router_relays_nothing()
    {
        Start();
        Router.RegisterResolver(new RawResolver(Echo with { ProcedureId = 9 }, (_) =>
        {
            return Task.CompletedTask;
        }));

        Deliver(First, RequestOf(1, Echo with { ServiceId = 99 }));
        Deliver(First, RequestOf(3));
        Deliver(First, new Envelope
        {
            Header = new RequestHeader { CallId = 5, ServiceId = Echo.ServiceId, ProcedureId = Echo.ProcedureId, DestinationId = 4 },
        });

        // a request of a layout to come
        _transport.Deliver(First, [0xA2, 0x10, 0, 3, 0, 0, 0, 7, 0, 2, 0, 1]);
        await Settle();

        // a refused destination's answer names none
        Assert.Equal(new FailureHeader { CallId = 5 }, _transport.Sent[2].Envelope.Header);
        Assert.Equal(
            ["first failure 1 ServiceUnknown", "first failure 3 ProcedureUnknown", "first failure 5 DestinationUnknown", "first failure 7 LayoutUnsupported"],
            SentSince());
    }

    [Fact]
    public async Task Are_the_only_envelopes_answered_any_other_is_reported()
    {
        Start();

        Deliver(First, new Envelope { Header = new NotificationHeader { CallId = 1 } });
        Deliver(First, ResultOf(2));

        // a result of a layout to come
        _transport.Deliver(Second, [0xA2, 0x11, 0, 2, 0, 0, 0, 3]);
        await Settle();

        Assert.Empty(_transport.Sent);
        Assert.Equal(["KindUnsupported first", "CallUnknown first", "LayoutUnsupported second"], Reported());
    }

    [Fact]
    public async Task Requests_that_fail_in_their_resolver_or_do_not_read_are_reported_with_their_connection()
    {
        var gone = new IOException("gone");

        Start();
        Router.RegisterResolver(new RawResolver(Echo, (_) =>
        {
            return Task.FromException(new InvalidOperationException("rejected"));
        }));
        Router.RegisterResolver(new RawResolver(News, (_) =>
        {
            throw new InvalidOperationException("thrown");
        }));

        // one at a time: the TypeScript side's order is its event loop's
        Deliver(First, RequestOf(1));
        await Settle();
        Deliver(Second, SubscribingOf(1));
        await Settle();
        _transport.DeliverText(First, "text");
        await Settle();

        // a refusal that cannot go out
        _transport.SendErrors[Second] = gone;
        Deliver(Second, RequestOf(3, Echo with { ServiceId = 99 }));
        await Settle();

        Assert.Equal(["rejected first", "thrown second", "EnvelopeMalformed first", "gone second"], Reported());
        Assert.Same(gone, _errors[3].Reason);

        // each failed resolver answered PROCEDURE_FAILED, beside the refusal the transport refused
        Assert.Equal(
            ["first failure 1 ProcedureFailed", "second failure 1 ProcedureFailed", "second failure 3 ServiceUnknown"],
            SentSince());
    }

    [Fact]
    public async Task That_fail_in_their_resolver_delivered_before_either_settles_are_reported_as_their_tasks_settle_after_one_that_does_not_read()
    {
        var gone = new IOException("gone");

        Start();
        Router.RegisterResolver(new RawResolver(Echo, (_) =>
        {
            return Task.FromException(new InvalidOperationException("rejected"));
        }));
        Router.RegisterResolver(new RawResolver(News, (_) =>
        {
            throw new InvalidOperationException("thrown");
        }));

        // * all three delivered in one turn of the router's scheduler, before any is taken
        _scheduler.Post(() =>
        {
            Deliver(First, RequestOf(1));
            Deliver(Second, SubscribingOf(1));
            _transport.DeliverText(First, "text");
        });
        await Settle();

        // a refusal that cannot go out
        _transport.SendErrors[Second] = gone;
        Deliver(Second, RequestOf(3, Echo with { ServiceId = 99 }));
        await Settle();

        Assert.Equal(["EnvelopeMalformed first", "rejected first", "thrown second", "gone second"], Reported());
        Assert.Same(gone, _errors[3].Reason);
        Assert.Equal(
            ["first failure 1 ProcedureFailed", "second failure 1 ProcedureFailed", "second failure 3 ServiceUnknown"],
            SentSince());
    }

    [Fact]
    public async Task Of_the_servers_own_parity_or_on_a_subscriptions_call_id_are_reported_on_their_connection_and_taken_on_another()
    {
        Start();
        _transport.Open(First);
        _transport.Open(Second);
        NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });
        Deliver(First, SubscribingOf(13));
        await Settle();
        SentSince();

        Deliver(First, SubscribingOf(13));
        Deliver(First, SubscribingOf(14));
        Deliver(Second, SubscribingOf(13));
        await Settle();

        Assert.Equal(["EnvelopeMalformed first", "EnvelopeMalformed first"], Reported());
        Assert.Equal(["second result 13 ok"], SentSince());
        Assert.Equal(["first 13", "second 13"], await SubscribedTo(News));
    }

    [Fact]
    public async Task Whose_answers_session_cannot_be_told_are_answered_by_nothing_and_reported()
    {
        var failure = new InvalidOperationException("no session");

        Start(new RouterServerOptions
        {
            SessionTokenOf = (_) =>
            {
                throw failure;
            },
        });
        EchoOf((_, response) =>
        {
            return response.Answer("ok");
        });
        Deliver(First, RequestOf(1));
        await Settle();

        Assert.Empty(_transport.Sent);
        Assert.Equal(["no session first"], Reported());
        Assert.Same(failure, _errors[0].Reason);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_connection_s_requests_are_each_asked_their_session_of_its_sessionOf_once_their_call_id_held_before_their_admission_which_reads_it_as_their_callback_does(bool sequential)
    {
        var token = SessionToken.Parse("AAECAwQFBgcICQoLDA0ODw");
        var other = sequential ? SessionToken.Parse("AQIDBAUGBwgJCgsMDQ4PEA") : SessionToken.FromBytes(Enumerable.Repeat((byte)2, 16).ToArray());
        var order = new List<string>();
        var admissions = new List<CallSession?>();
        var callbacks = new List<CallSession?>();
        var without = sequential ? 1u : 31u;
        var withSession = sequential ? 3u : 33u;
        var refused = sequential ? 5u : 35u;

        Start(new RouterServerOptions
        {
            SessionOf = (request, signal) =>
            {
                var (connectionHandle, header) = (request.ConnectionHandle, request.Header);
                order.Add($"session {NameOf(connectionHandle)} {header.CallId} {(signal.IsCancellationRequested ? "aborted" : "live")}");
                return ValueTask.FromResult(header.Credential is null ? null : CallSession.ConnectionSessionOf(header.Credential, (token, "ada")));
            },
        });
        Services.GetRequestResolver(Echo, new RequestResolverDependencies<string, string>
        {
            Serializer = Text,
            BeforeRequest = new BeforeRequest((request) =>
            {
                order.Add($"admit {request.Header.CallId} {request.Session?.Data ?? "none"}");
                admissions.Add(request.Session);
                return true;
            }),
        })((request, response) =>
        {
            order.Add($"callback {request.Header.CallId} {request.Session?.Data ?? "none"}");
            callbacks.Add(request.Session);
            return response.Answer("ok");
        });

        if (sequential)
        {
            Deliver(First, RequestOf(without));
            await Settle();
            Deliver(First, Presenting(RequestOf(withSession), token));
            await Settle();
            Deliver(First, Presenting(RequestOf(refused), other));
        }
        else
        {
            _scheduler.Post(() =>
            {
                Deliver(First, RequestOf(without));
                Deliver(First, Presenting(RequestOf(withSession), token));
                Deliver(First, Presenting(RequestOf(refused), other));
            });
        }
        await Settle();
        Assert.Equal(sequential ? new[]
        {
            $"session first {without} live", $"admit {without} none", $"callback {without} none",
            $"session first {withSession} live", $"admit {withSession} ada", $"callback {withSession} ada",
            $"session first {refused} live",
        } : [
            $"session first {without} live", $"admit {without} none",
            $"session first {withSession} live", $"admit {withSession} ada", $"session first {refused} live",
            $"callback {without} none", $"callback {withSession} ada",
        ], order);
        Assert.NotNull(admissions[1]);
        Assert.Same(admissions[1], callbacks[1]);
        Assert.Equal(sequential
            ? new[] { $"first result {without} ok", $"first result {withSession} ok", $"first failure {refused} SessionRequired" }
            : [$"first failure {refused} SessionRequired", $"first result {without} ok", $"first result {withSession} ok"], SentSince());
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task Requests_run_in_none_without_a_sessionOf_and_one_presenting_a_credential_is_refused_SESSION_REQUIRED_or_CREDENTIAL_UNSUPPORTED()
    {
        var token = SessionToken.Parse("AAECAwQFBgcICQoLDA0ODw");

        Start(new RouterServerOptions
        {
            SessionTokenOf = (_) =>
            {
                return token;
            },
        });
        EchoOf((request, response) =>
        {
            return response.Answer(request.Session is null ? "none" : "a session");
        });
        Deliver(First, RequestOf(1));
        await Settle();
        Deliver(First, Presenting(RequestOf(3), token));
        Deliver(First, Presenting(RequestOf(5), Credential.Jwt("a.b.c")));
        await Settle();

        Assert.Equal(["first result 1 none", "first failure 3 SessionRequired", "first failure 5 CredentialUnsupported"], SentSince());
    }

    [Fact]
    public void Refuse_a_second_resolver_for_one_procedure()
    {
        Start();

        var resolver = new RawResolver(Echo, (_) =>
        {
            return Task.CompletedTask;
        });

        Router.RegisterResolver(resolver);

        Assert.Throws<ArgumentException>(() =>
        {
            Router.RegisterResolver(resolver);
        });
    }

    [Fact]
    public async Task Tells_a_command_made_with_the_call_id_its_router_drew_on_its_connection()
    {
        Start();

        var command = Services.GetCommand(Echo, new RequestDependencies<string, string> { Serializer = Text });
        var steps = new List<(DebugDirection Direction, DebugType Type, uint? CallId, string? ConnectionHandle)>();

        Services.Debug += (_, told) =>
        {
            lock (steps)
            {
                steps.Add((told.Direction, told.Type, told.CallId, told.ConnectionHandle));
            }
        };
        _transport.Open(First);
        _transport.Open(Second);

        var running = command.To(Second)("run", new CommandOptions { Timeout = TimeSpan.FromSeconds(1) });

        Deliver(Second, ResultOf(2, "done"));

        Assert.Equal("done", await running.WaitAsync(Patience, Cancelled));
        Assert.Equal<(DebugDirection, DebugType, uint?, string?)>(
            [(DebugDirection.Tx, DebugType.Command, 2, Second), (DebugDirection.Rx, DebugType.Command, 2, Second)],
            steps);
    }

    [Fact]
    public async Task Go_to_the_connection_their_options_name_on_even_call_ids_and_resolve_with_that_connections_result_alone()
    {
        Start(new RouterServerOptions
        {
            SessionTokenOf = (_) =>
            {
                return Token;
            },
        });
        _transport.Open(First);
        _transport.Open(Second);

        var answering = Router.Request(BytesOf("ping"), CommandOf(First));

        await Settle();

        // a request presents no session
        var (connectionHandle, envelope) = Assert.Single(_transport.Sent);

        Assert.Equal(First, connectionHandle);
        Assert.Equal(new RequestHeader { CallId = 2, ServiceId = 2, ProcedureId = 1 }, envelope.Header);
        Assert.Equal("ping", TextOf(envelope.Payload));

        // the same call id, from another connection, answers nothing
        Deliver(Second, ResultOf(2));
        await Settle();
        Assert.False(answering.IsCompleted);
        Deliver(First, ResultOf(2, "pong"));

        Assert.Equal("pong", TextOf((await answering.WaitAsync(Patience, Cancelled)).Payload));
        await Settle();
        Assert.Equal(["CallUnknown second"], Reported());
        Assert.Equal(["Request first", "Response first"], _activity);
    }

    [Fact]
    public async Task Name_their_connection_and_it_must_be_open_a_server_holds_no_subscription()
    {
        Start();

        var unnamed = await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return Router.Request(
                ReadOnlyMemory<byte>.Empty,
                new RouterRequest(Echo, new ResolvedRequestOptions { Timeout = TimeSpan.FromSeconds(1) })).WaitAsync(Patience, Cancelled);
        });
        Assert.StartsWith("a server request names the connection it goes to", unnamed.Message, StringComparison.Ordinal);
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return Router.Request(ReadOnlyMemory<byte>.Empty, CommandOf(First)).WaitAsync(Patience, Cancelled);
        });

        _transport.Open(First);

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return Router.Request(
                ReadOnlyMemory<byte>.Empty,
                CommandOf(First) with { Subscribes = new StandingNotification(News) }).WaitAsync(Patience, Cancelled);
        });

        _transport.Closed(First);

        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return Router.Request(ReadOnlyMemory<byte>.Empty, CommandOf(First)).WaitAsync(Patience, Cancelled);
        });
    }

    [Fact]
    public async Task Reach_a_connection_that_spoke_before_the_router_saw_it_open()
    {
        Start();

        // an advisory kind, which is skipped
        _transport.Deliver(First, Convert.FromHexString("A180000200000001"));

        var answering = Router.Request(ReadOnlyMemory<byte>.Empty, CommandOf(First));

        await Settle();
        Deliver(First, ResultOf(_transport.Sent[^1].Envelope.Header.CallId));

        Assert.NotNull(await answering.WaitAsync(Patience, Cancelled));
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task Reject_with_the_failure_answered_time_out_and_are_rejected_when_their_connection_closes()
    {
        Start();
        _transport.Open(First);
        _transport.Open(Second);

        var failed = Router.Request(ReadOnlyMemory<byte>.Empty, CommandOf(First));

        await Settle();
        Deliver(First, new Envelope
        {
            Header = new FailureHeader { CallId = 2 },
            Failure = Failure.OfProtocol(ProtocolCode.ProcedureUnknown, "why"),
        });

        var failure = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return failed.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal((ushort)ProtocolCode.ProcedureUnknown, failure.Code);
        Assert.Equal("why", failure.Detail);
        Assert.Equal(FailureOrigin.Peer, failure.Origin);
        Assert.Equal(RouterSide.Client, failure.Side);

        var timing = Router.Request(ReadOnlyMemory<byte>.Empty, CommandOf(First, TimeSpan.FromMilliseconds(10)));

        await Settle();
        _time.Advance(TimeSpan.FromMilliseconds(10));
        await Settle();

        // ! ended by its own timer, in its router's turn: no wait of the test's stands for it
        Assert.True(timing.IsCompleted);
        Assert.Equal(
            "no answer came in 10 milliseconds",
            (await Assert.ThrowsAsync<TimeoutException>(() =>
            {
                return timing;
            })).Message);

        var closing = Router.Request(ReadOnlyMemory<byte>.Empty, CommandOf(First));
        var staying = Router.Request(ReadOnlyMemory<byte>.Empty, CommandOf(Second));

        await Settle();
        _transport.Closed(First);
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return closing.WaitAsync(Patience, Cancelled);
        });

        Deliver(Second, ResultOf(8));

        Assert.NotNull(await staying.WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Present_opaque_when_they_ask_their_connections_session_as_session_token_of_gives_it_and_fail_before_they_go_session_required_when_it_has_none()
    {
        var token = SessionToken.Parse("AAECAwQFBgcICQoLDA0ODw");
        SessionToken? held = null;

        // the first's session as its provider gives it as each request goes, the second's none
        Start(new RouterServerOptions
        {
            SessionTokenOf = (connectionHandle) =>
            {
                return connectionHandle == First ? held : null;
            },
        });
        _transport.Open(First);
        _transport.Open(Second);

        RouterRequest PresentingOpaque(string connectionHandle)
        {
            return CommandOf(connectionHandle) with { Options = CommandOf(connectionHandle).Options with { Credential = Credential.Opaque() } };
        }

        async Task Refused(string connectionHandle)
        {
            var refused = await Assert.ThrowsAsync<FailureException>(() =>
            {
                return Router.Request(ReadOnlyMemory<byte>.Empty, PresentingOpaque(connectionHandle)).WaitAsync(Patience, Cancelled);
            });

            Assert.Equal(
                ((ushort)ProtocolCode.SessionRequired, FailureOrigin.Local, RouterSide.Server),
                (refused.Code, refused.Origin, refused.Side));
        }

        await Refused(First);

        // the first's provider gives one now, which the second's does not
        held = token;
        await Refused(Second);
        await Settle();

        Assert.Empty(_transport.Sent);

        var answering = Router.Request(ReadOnlyMemory<byte>.Empty, PresentingOpaque(First));

        await Settle();

        var (connectionHandle, envelope) = Assert.Single(_transport.Sent);

        Assert.Equal(
            (First, new RequestHeader { CallId = 2, ServiceId = 2, ProcedureId = 1, Credential = Credential.Opaque(token) }),
            (connectionHandle, envelope.Header));
        Deliver(First, ResultOf(2));
        Assert.NotNull(await answering.WaitAsync(Patience, Cancelled));
    }

    [Fact]
    public async Task Refuse_a_payload_too_large_here()
    {
        Start();
        _transport.Open(First);

        var failure = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return Router.Request(new byte[0x1000001], CommandOf(First)).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal((ushort)ProtocolCode.PayloadTooLarge, failure.Code);
        Assert.Equal(RouterSide.Server, failure.Side);
        Assert.Empty(_transport.Sent);
    }

    [Fact]
    public async Task A_command_that_times_out_is_cancelled_on_its_even_call_id()
    {
        Start();
        _transport.Open(First);

        var asking = Router.Request(BytesOf("ping"), CommandOf(First, TimeSpan.FromMilliseconds(20)));

        await Settle();
        _time.Advance(TimeSpan.FromMilliseconds(20));
        await Settle();

        // ! ended by its own timer, in its router's turn: no wait of the test's stands for it
        Assert.True(asking.IsCompleted);
        Assert.Equal(
            "no answer came in 20 milliseconds",
            (await Assert.ThrowsAsync<TimeoutException>(() =>
            {
                return asking;
            })).Message);

        Assert.Equal(["first request 2 ping", "first cancel 2"], SentSince());
    }

    [Fact]
    public async Task A_notification_s_successful_answer_subscribes_the_connection_under_its_call_id_once_before_the_answer_goes_out_a_plain_request_s_does_not()
    {
        var subscribedWhenSent = new List<string>();

        Start();

        // * who a notification would reach as each answer is handed over, read in its router's turn
        // by a filter that keeps none: through its own form, as a public notify made there is taken
        // in a later turn
        _transport.OnSend = (connectionHandle, _) =>
        {
            var reached = new List<string>();
            var probing = Router.NotifyOnLoop(BytesOf(Probe), new NotifyRequest
            {
                Procedure = News.Address,
                Filter = (subscriber) =>
                {
                    reached.Add(subscriber.ConnectionHandle == connectionHandle ? "itself" : "another");

                    return false;
                },
            });

            subscribedWhenSent.Add(probing.IsCompletedSuccessfully ? $"[{string.Join(", ", reached)}]" : "not in its turn");
        };
        _transport.Open(First);
        _transport.Open(Second);
        EchoOf((_, response) =>
        {
            return response.Answer("plain");
        });
        NotifierOf((request, response) =>
        {
            return request.Payload == "refuse" ? response.Fail(Failure.OfApplication(1)) : response.Answer("ok");
        });

        Deliver(First, RequestOf(1));
        Deliver(First, SubscribingOf(3, "in"));
        Deliver(First, SubscribingOf(5, "in"));
        Deliver(Second, SubscribingOf(1, "refuse"));
        await Settle();

        // the plain answer subscribed nobody; the first answer went out with its connection subscribed
        Assert.Equal(["[]", "[itself]", "[itself]", "[another]"], subscribedWhenSent);
        Assert.Equal("second failure 1 1", SentSince()[3]);

        // the first subscription is kept: a later successful request moves nothing
        _transport.OnSend = null;
        Assert.Equal(["first 3"], await SubscribedTo(News));
    }

    [Fact]
    public async Task An_ordinary_request_answered_before_any_subscription_takes_no_place_the_subscription_after_it_is_kept()
    {
        Start();
        _transport.Open(First);

        var news = NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });

        Deliver(First, RequestOf(1, News));
        await Settle();
        Deliver(First, SubscribingOf(3));
        await Settle();
        _transport.Sent.Clear();
        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["first notification 3 flash"], SentSince());
        Assert.Equal(["first 3"], await SubscribedTo(News));
    }

    [Fact]
    public async Task An_Activity_listener_that_throws_is_reported_once_with_its_connection_the_listeners_after_it_told_and_the_notification_goes()
    {
        Start();
        _transport.Open(First);

        var thrown = new InvalidOperationException("an activity listener that throws");
        var told = new List<(RouterActivity Activity, string ConnectionHandle)>();
        var news = NotifierOf(async (_, response) =>
        {
            await response.RegisterNotification();
            await response.Answer("ok");
        });

        Deliver(First, SubscribingOf(1));
        await Settle();
        _transport.Sent.Clear();
        Router.Activity += (_, _) =>
        {
            throw thrown;
        };
        Router.Activity += (activity, connectionHandle) =>
        {
            told.Add((activity, connectionHandle));
        };
        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["first notification 1 flash"], SentSince());
        Assert.Equal([(RouterActivity.Notification, First)], told);
        Assert.Equal<(Exception, string?)>([(thrown, First)], _errors);
    }

    [Fact]
    public async Task A_callback_that_subscribes_an_ordinary_request_fails_is_reported_and_subscribes_nothing()
    {
        Start();
        _transport.Open(First);
        NotifierOf(async (_, response) =>
        {
            await response.RegisterNotification();
            await response.Answer("ok");
        });

        Deliver(First, RequestOf(1, News));
        await Settle();

        Assert.Equal(["first failure 1 ProcedureFailed"], SentSince());
        Assert.IsType<InvalidOperationException>(Assert.Single(_errors).Reason);
        Assert.Empty(await SubscribedTo(News));
    }

    [Fact]
    public async Task Notify_reaches_each_subscriber_under_the_call_id_it_subscribed_with_and_announces_no_session()
    {
        Start(new RouterServerOptions
        {
            SessionTokenOf = (connectionHandle) =>
            {
                return connectionHandle == First ? Token : OtherToken;
            },
        });
        _transport.Open(First);
        _transport.Open(Second);

        var news = NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });

        Deliver(First, SubscribingOf(13));
        Deliver(Second, SubscribingOf(21));
        await Settle();
        _transport.Sent.Clear();
        _activity.Clear();
        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(
            [(First, new NotificationHeader { CallId = 13 }), (Second, new NotificationHeader { CallId = 21 })],
            _transport.Sent.Select((entry) =>
            {
                return (entry.ConnectionHandle, entry.Envelope.Header);
            }));
        Assert.Equal(["first notification 13 flash", "second notification 21 flash"], SentSince());
        Assert.Equal(["Notification first", "Notification second"], _activity);
    }

    [Fact]
    public async Task Notify_reaches_only_those_its_options_keep()
    {
        Start();
        _transport.Open(First);
        _transport.Open(Second);
        _transport.Open(Third);

        var news = NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });

        Deliver(First, SubscribingOf(1));
        Deliver(Second, SubscribingOf(1));
        Deliver(Third, SubscribingOf(1));
        await Settle();

        async Task<List<string>> Reached(Notifier<string>? notifier = null, NotifyOptions? options = null)
        {
            _transport.Sent.Clear();
            await (notifier ?? news.Notify)("flash", options).WaitAsync(Patience, Cancelled);
            await Settle();

            return [.. _transport.Sent.Select((entry) =>
            {
                return NameOf(entry.ConnectionHandle);
            })];
        }

        bool IsNotFirst(Subscriber subscriber)
        {
            return subscriber.ConnectionHandle != First;
        }

        Assert.Equal(["first", "second", "third"], await Reached());
        Assert.Equal(["first", "third"], await Reached(news.ToOthers(Second)));
        Assert.Equal(["third", "first"], await Reached(news.ToEach([Third, First, Third])));
        Assert.Equal(["second", "third"], await Reached(options: new NotifyOptions { Filter = IsNotFirst }));
        Assert.Equal(["second"], await Reached(news.ToOthers(Third), new NotifyOptions { Filter = IsNotFirst }));
    }

    [Fact]
    public async Task Notify_sends_to_none_when_its_filter_throws_on_any()
    {
        var failure = new InvalidOperationException("no such user");
        var seen = new List<Exception?>();

        Start();
        _transport.Open(First);
        _transport.Open(Second);
        Services.Debug += (error, _) =>
        {
            lock (seen)
            {
                seen.Add(error);
            }
        };

        var news = NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });

        bool Filter(Subscriber subscriber)
        {
            if (subscriber.ConnectionHandle == Second)
            {
                throw failure;
            }

            return true;
        }

        Deliver(First, SubscribingOf(1));
        Deliver(Second, SubscribingOf(1));
        await Settle();
        _transport.Sent.Clear();

        await news.Notify("flash", new NotifyOptions { Filter = Filter }).WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Empty(_transport.Sent);

        // its manager tells its debug event of the failure, which its router's notify throws
        Assert.Contains(failure, seen);

        var thrown = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return Router.Notify(BytesOf("flash"), new NotifyRequest { Procedure = News.Address, Filter = Filter }).WaitAsync(Patience, Cancelled);
        });

        Assert.Same(failure, thrown);
        Assert.Empty(_transport.Sent);
    }

    // spec 11.7.3
    [Fact]
    public async Task A_connection_that_closes_is_no_longer_notified_and_one_that_cannot_take_it_keeps_none_from_the_others()
    {
        var full = new IOException("full");

        Start();
        _transport.Open(First);
        _transport.Open(Second);

        var news = NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });

        Deliver(First, SubscribingOf(1));
        Deliver(Second, SubscribingOf(1));
        await Settle();
        _transport.SendErrors[First] = full;
        _transport.Sent.Clear();
        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["full first"], Reported());
        Assert.Same(full, _errors[0].Reason);
        Assert.Equal(["first notification 1 flash", "second notification 1 flash"], SentSince());
        Assert.Equal(["Notification second"], _activity);

        _transport.Closed(First);
        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["second notification 1 flash"], SentSince());
        Assert.Single(_errors);
    }

    [Fact]
    public async Task Notify_refuses_a_payload_too_large_for_each_connection_and_reports_it_with_that_connection()
    {
        Start();
        _transport.Open(First);
        NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });
        Deliver(First, SubscribingOf(1));
        await Settle();
        _transport.Sent.Clear();

        await Router.Notify(new byte[0x1000001], new NotifyRequest { Procedure = News.Address }).WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Empty(_transport.Sent);
        Assert.Equal(["PayloadTooLarge first"], Reported());
    }

    [Fact]
    public async Task Notify_sends_a_notification_in_one_envelope_of_the_router_s_limits_or_refuses_it_for_each_connection()
    {
        Start(new RouterServerOptions { Limits = new RouterLimits { ChunkBytes = 64, MaximumEnvelopeBytes = 64, WindowBytes = 128 } });
        _transport.Open(First);
        _transport.Open(Second);
        NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });
        Deliver(First, SubscribingOf(1));
        Deliver(Second, SubscribingOf(1));
        await Settle();
        _transport.Sent.Clear();

        // its header takes 8 bytes of the 64
        await Router.Notify(new byte[57], new NotifyRequest { Procedure = News.Address }).WaitAsync(Patience, Cancelled);
        await Router.Notify(new byte[56], new NotifyRequest { Procedure = News.Address }).WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["PayloadTooLarge first", "PayloadTooLarge second"], Reported());
        Assert.Equal(2, SentSince().Count);
        Assert.Throws<ArgumentException>(() =>
        {
            return new RouterServer(_transport, new RouterServerOptions { Limits = new RouterLimits { WindowBytes = 1 } });
        });

        // it shows them, and which side it is
        Assert.Equal(RouterSide.Server, Router.Side);
        Assert.Equal(64, Router.Limits.ChunkBytes);
        Assert.Equal(64, Router.Limits.MaximumEnvelopeBytes);

        // and passes on what hears its own request handed to the transport
        var heard = new List<bool>();
        var asking = Router.Request(new byte[] { 1 }, CommandOf(First) with
        {
            OnSent = (isHanded) =>
            {
                lock (heard)
                {
                    heard.Add(isHanded);
                }
            },
        });

        await Settle();
        Assert.Equal([true], heard);
        Router.Dispose();
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return asking.WaitAsync(Patience, Cancelled);
        });
    }

    [Fact]
    public async Task A_connection_that_closes_before_its_answer_goes_out_is_not_subscribed()
    {
        var closed = new TaskCompletionSource();
        var answered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        Start();
        _transport.Open(First);
        NotifierOf(async (_, response) =>
        {
            await closed.Task;
            await response.Answer("ok");
            answered.SetResult();
        });

        Deliver(First, SubscribingOf(1));
        await Settle();
        _transport.Closed(First);
        await Settle();
        closed.SetResult();
        await answered.Task.WaitAsync(Patience, Cancelled);

        Assert.Empty(await SubscribedTo(News));
        Assert.Empty(_transport.Sent);
    }

    [Fact]
    public async Task A_callback_that_subscribes_before_it_answers_gets_its_request_s_call_id_and_the_one_held_each_time_after()
    {
        Start();
        _transport.Open(First);

        var news = NotifierOf(async (_, response) =>
        {
            var callId = await response.RegisterNotification();

            await response.Answer(callId.ToString(CultureInfo.InvariantCulture));
        });

        Deliver(First, SubscribingOf(7));
        Deliver(First, SubscribingOf(9));
        await Settle();

        Assert.Equal(["first result 7 7", "first result 9 7"], SentSince());
        Assert.Equal(["first 7"], await SubscribedTo(News));

        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["first notification 7 flash"], SentSince());
    }

    [Fact]
    public async Task Keeps_apart_the_subscribing_calls_in_flight_on_one_connection_each_settled_by_its_own_answer()
    {
        var gates = new Dictionary<ushort, TaskCompletionSource>
        {
            [News.ProcedureId] = new(),
            [Other.ProcedureId] = new(),
        };
        Procedure[] procedures = [News, Other];

        Start();
        _transport.Open(First);

        foreach (var procedure in procedures)
        {
            NotifierOf(
                async (request, response) =>
                {
                    await response.RegisterNotification();
                    await gates[request.Header.ProcedureId].Task;
                    await (request.Payload == "refuse" ? response.Fail(Failure.OfApplication(1)) : response.Answer("ok"));
                },
                procedure);
        }

        Deliver(First, SubscribingOf(1, "refuse"));
        Deliver(First, SubscribingOf(3, "in", Other));
        await Settle();

        Assert.Equal(["first 1"], await SubscribedTo(News));
        Assert.Equal(["first 3"], await SubscribedTo(Other));

        gates[News.ProcedureId].SetResult();
        gates[Other.ProcedureId].SetResult();
        await Settle();

        Assert.Empty(await SubscribedTo(News));
        Assert.Equal(["first 3"], await SubscribedTo(Other));
    }

    [Fact]
    public async Task What_an_answer_subscribed_goes_with_it_when_it_is_a_failure_or_does_not_go_out()
    {
        Start();
        _transport.Open(First);
        _transport.Open(Second);
        NotifierOf(async (request, response) =>
        {
            if (request.Payload != "implicit")
            {
                await response.RegisterNotification();
            }

            await (request.Payload == "refuse" ? response.Fail(Failure.OfApplication(1)) : response.Answer("ok"));
        });

        // a failure answered, after its callback subscribed
        Deliver(First, SubscribingOf(1, "refuse"));
        await Settle();

        Assert.Empty(await SubscribedTo(News));

        // answers that cannot go out, whoever subscribed
        _transport.SendErrors[Second] = new IOException("gone");
        Deliver(Second, SubscribingOf(1, "explicit"));

        // undone before the next answers, so that one subscribes the connection itself
        await Settle();
        Deliver(Second, SubscribingOf(3, "implicit"));
        await Settle();
        _transport.SendErrors.Clear();

        Assert.Empty(await SubscribedTo(News));
        Assert.Equal(["gone second", "gone second"], Reported());
    }

    [Fact]
    public async Task A_subscription_s_result_too_large_for_one_envelope_is_refused_answered_as_failed_and_subscribes_nothing()
    {
        // one byte past what a result's envelope holds whole, its announcement counted: a chunk's
        // 1 MiB less its header's 8 bytes and an announcement's 20
        var large = new string('x', 1_048_549);

        Assert.Equal(
            RouterLimits.Default.ChunkBytes + 1,
            EnvelopeCodec.HeaderBytesOf(new ResultHeader { CallId = 1, Credential = Token }) + large.Length);
        Start();
        _transport.Open(First);
        NotifierOf(async (request, response) =>
        {
            if (request.Payload == "explicit")
            {
                await response.RegisterNotification();
            }

            await response.Answer(large);
        });

        // whether its callback subscribed, or its answer would have
        Deliver(First, SubscribingOf(1, "explicit"));
        Deliver(First, SubscribingOf(3, "implicit"));
        await Settle();

        Assert.Empty(await SubscribedTo(News));
        Assert.Equal(["first failure 1 ProcedureFailed", "first failure 3 ProcedureFailed"], SentSince());
        Assert.Equal(["PayloadTooLarge first", "PayloadTooLarge first"], Reported());
    }

    [Fact]
    public async Task A_callback_subscribes_only_an_open_connection_and_fails_otherwise()
    {
        var closed = new TaskCompletionSource();
        var thrown = new List<Exception>();

        Start();
        _transport.Open(First);
        NotifierOf(async (_, response) =>
        {
            await closed.Task;

            try
            {
                await response.Answer((await response.RegisterNotification()).ToString(CultureInfo.InvariantCulture));
            }
            catch (Exception reason)
            {
                thrown.Add(reason);

                throw;
            }
        });

        Deliver(First, SubscribingOf(1));
        await Settle();
        _transport.Closed(First);
        await Settle();
        closed.SetResult();
        await Settle();

        Assert.Empty(await SubscribedTo(News));
        Assert.IsType<DisconnectException>(Assert.Single(thrown));

        // nor answered, nor reported: its connection took the call away, and its call id may be
        // another's now
        Assert.Empty(_transport.Sent);
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task A_subscription_goes_only_to_a_request_this_router_dispatched_a_copy_of_its_header_is_refused_and_subscribes_nothing()
    {
        var handed = new List<RequestResolverProps>();

        Start();
        _transport.Open(First);
        Router.RegisterResolver(new RawResolver(News, (props) =>
        {
            handed.Add(props);

            return Task.CompletedTask;
        }));
        Deliver(First, SubscribingOf(1));
        await Settle();

        var request = Assert.Single(handed);

        // a copy of its header was never dispatched: no call is tied to it (spec 9.3)
        await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return Router.Subscribe(new AnswerTarget(request.ConnectionHandle, request.Header with { })).WaitAsync(Patience, Cancelled);
        });
        Assert.Empty(await SubscribedTo(News));

        // its own header subscribes it, the copy having marked nothing
        Assert.Equal(1u, await Router.Subscribe(new AnswerTarget(request.ConnectionHandle, request.Header)).WaitAsync(Patience, Cancelled));
        Assert.Equal(["first 1"], await SubscribedTo(News));
        Assert.Empty(_transport.Sent);
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task A_cancel_takes_away_what_its_call_subscribed_in_flight_and_nothing_answers_it()
    {
        var held = new TaskCompletionSource();

        Start();
        _transport.Open(First);
        NotifierOf(async (_, response) =>
        {
            await response.RegisterNotification();
            await held.Task;
            await response.Answer("ok");
        });

        Deliver(First, SubscribingOf(1));
        await Settle();

        Assert.Equal(["first 1"], await SubscribedTo(News));

        Deliver(First, CancelOf(1));
        held.SetResult();
        await Settle();

        Assert.Empty(await SubscribedTo(News));
        Assert.Empty(_transport.Sent);
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task A_callback_that_subscribes_once_its_call_was_cancelled_subscribes_nothing_and_the_next_one_is_kept()
    {
        var thrown = new List<Exception>();
        var cancelled = new TaskCompletionSource();
        var calls = 0;

        Start();
        _transport.Open(First);

        var news = NotifierOf(async (_, response) =>
        {
            calls += 1;

            // the first one is slow, and its requester gives up meanwhile
            if (calls == 1)
            {
                await cancelled.Task;
            }

            try
            {
                await response.Answer((await response.RegisterNotification()).ToString(CultureInfo.InvariantCulture));
            }
            catch (Exception reason)
            {
                thrown.Add(reason);

                throw;
            }
        });

        Deliver(First, SubscribingOf(1));
        await Settle();
        Deliver(First, CancelOf(1));
        await Settle();
        cancelled.SetResult();
        await Settle();

        Assert.IsType<OperationCanceledException>(Assert.Single(thrown));
        Assert.Empty(await SubscribedTo(News));

        // subscribed again, it hears what comes
        Deliver(First, SubscribingOf(3));
        await Settle();
        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["first result 3 3", "first notification 3 flash"], SentSince());
    }

    [Fact]
    public async Task A_cancel_takes_an_established_subscription_away_on_its_own_connection_alone()
    {
        Start();
        _transport.Open(First);
        _transport.Open(Second);

        var news = NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });

        Deliver(First, SubscribingOf(1));
        Deliver(Second, SubscribingOf(1));
        await Settle();
        _transport.Sent.Clear();

        // another connection's cancel touches nothing of this one
        Deliver(Second, CancelOf(1));
        await Settle();
        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["first notification 1 flash"], SentSince());
        Assert.Equal(["first 1"], await SubscribedTo(News));
    }

    [Fact]
    public async Task Takes_the_place_when_that_call_fails_and_hears_what_comes()
    {
        var news = StartHolding(Outcome.Fail);

        await Settle();

        Assert.Equal(["first 1"], await SubscribedTo(News));

        _released.SetResult();
        await Settle();
        _transport.Sent.Clear();
        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["first notification 3 flash"], SentSince());
    }

    [Fact]
    public async Task Takes_the_place_when_that_call_is_cancelled()
    {
        StartHolding(Outcome.Cancel);
        await Settle();
        Deliver(First, CancelOf(1));
        await Settle();

        Assert.Equal(["first 3"], await SubscribedTo(News));
    }

    [Fact]
    public async Task Takes_the_place_when_the_answer_of_that_call_cannot_go_out()
    {
        StartHolding(Outcome.Answer);
        await Settle();
        _transport.SendErrors[First] = new IOException("gone");
        _released.SetResult();
        await Settle();
        _transport.SendErrors.Clear();

        Assert.Equal(["first 3"], await SubscribedTo(News));
    }

    [Fact]
    public async Task Stays_out_once_that_call_is_answered_and_does_not_take_a_place_it_leaves_later()
    {
        StartHolding(Outcome.Answer);
        await Settle();
        _released.SetResult();
        await Settle();

        // the holder answered keeps hearing
        Assert.Equal(["first 1"], await SubscribedTo(News));

        // the requester of the call that holds it lets go of it: the place is no one's
        Deliver(First, CancelOf(1));

        Assert.Empty(await SubscribedTo(News));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Takes_nothing_once_cancelled_or_unsubscribed_itself(bool isCancelled)
    {
        StartHolding(Outcome.Fail);
        await Settle();

        if (isCancelled)
        {
            Deliver(First, CancelOf(3));
        }
        else
        {
            // waiting, it holds no subscription to take away
            Assert.False(await Router.Unsubscribe(new CallAddress(3, First)).WaitAsync(Patience, Cancelled));
        }

        await Settle();
        _released.SetResult();
        await Settle();

        Assert.Empty(await SubscribedTo(News));
    }

    [Fact]
    public async Task Waits_by_procedure_two_held_on_one_connection_each_hand_their_own_place_over()
    {
        Procedure[] procedures = [News, Other];

        Start();
        _transport.Open(First);

        foreach (var procedure in procedures)
        {
            NotifierOf(
                async (request, response) =>
                {
                    await response.RegisterNotification();

                    if (request.Payload == "hold")
                    {
                        await _released.Task;
                        await response.Fail(Failure.OfApplication(1));

                        return;
                    }

                    await response.Answer("ok");
                },
                procedure);
        }

        Deliver(First, SubscribingOf(1, "hold"));
        Deliver(First, SubscribingOf(3, "hold", Other));
        Deliver(First, SubscribingOf(5, "subscribe"));
        Deliver(First, SubscribingOf(7, "subscribe", Other));
        await Settle();
        _released.SetResult();
        await Settle();

        Assert.Equal(["first 5"], await SubscribedTo(News));
        Assert.Equal(["first 7"], await SubscribedTo(Other));
    }

    [Fact]
    public async Task Is_the_first_answered_one_answered_after_it_waits_for_nothing()
    {
        StartHolding(Outcome.Fail);
        Deliver(First, SubscribingOf(5, "subscribe"));
        await Settle();
        _released.SetResult();
        await Settle();

        Assert.Equal(["first 3"], await SubscribedTo(News));
    }

    [Fact]
    public async Task Takes_no_place_on_a_connection_that_closed_as_the_answer_of_that_call_failed_to_go_out()
    {
        var sending = new TaskCompletionSource();

        StartHolding(Outcome.Answer);
        await Settle();

        // the answer waits at the transport, which has it, until the close was heard, then fails
        _transport.Pending = sending;
        _released.SetResult();
        await Settle();
        _transport.Closed(First);
        await Settle();
        sending.SetException(new IOException("gone"));
        await Settle();

        // * its resolver, which outlived its call, was told as its connection closed (spec 9.10):
        // what it fails with after is its connection's, reported by none
        Assert.Empty(Reported());
        Assert.Empty(await SubscribedTo(News));
    }

    [Fact]
    public async Task Is_ended_as_an_established_one_when_the_session_ends_and_takes_nothing_after()
    {
        StartHolding(Outcome.Fail);
        await Settle();
        _transport.Sent.Clear();
        await Router.DropSubscriptions(First, Failure.OfProtocol(ProtocolCode.SessionRequired)).WaitAsync(Patience, Cancelled);
        _released.SetResult();
        await Settle();

        Assert.Equal(["first failure 3 SessionRequired", "first failure 1 1"], SentSince());
        Assert.Empty(await SubscribedTo(News));
    }

    [Fact]
    public async Task A_subscription_answered_once_another_holds_its_place_answered_already_waits_for_nothing()
    {
        Start();
        _transport.Open(First);
        NotifierOf(async (_, response) =>
        {
            await response.Answer((await response.RegisterNotification()).ToString(CultureInfo.InvariantCulture));
        });
        Deliver(First, SubscribingOf(1));
        await Settle();
        Deliver(First, SubscribingOf(3));
        await Settle();

        // the place is left, and no one takes it
        Deliver(First, CancelOf(1));

        Assert.Empty(await SubscribedTo(News));
    }

    [Theory]
    [InlineData(int.MaxValue)]
    [InlineData(1)]
    public async Task A_server_s_router_with_no_server_lets_go_of_all_it_holds_though_its_transport_throws_as_it_is_let_go_of_and_gives_the_throw(int times)
    {
        var scheduler = new SerialScheduler();
        var transport = new ActingServerTransport();
        var router = new RouterServer(transport, new RouterServerOptions { ResolverScheduler = scheduler, Scheduler = scheduler });
        var errors = new List<string>();

        router.Error += (reason, _) =>
        {
            errors.Add(reason.Message);
        };
        transport.Open(First);
        await scheduler.WhenIdle();

        var waiting = Acting.CallOf(router, (First, TimeSpan.FromHours(1), []));

        await scheduler.WhenIdle();
        transport.Removing = Acting.Refusing(times);
        Assert.Equal((Acting.ItsOwn, Acting.Settled), (Acting.ThrownBy(router.Dispose), Acting.ThrownBy(router.Dispose)));
        Assert.Equal(Acting.Unanswered, await Acting.OutcomeOf(waiting));
        await scheduler.WhenIdle();
        Assert.Empty(errors);
        Assert.All((await router.Gauges()).Counts, (count) =>
        {
            Assert.Equal(0, count.Value);
        });

        // * a later dispose takes off again the listener whose removal threw
        Assert.Equal(times == 1 ? 0 : 3, transport.Listeners);
    }

    [Fact]
    public async Task A_callback_that_subscribes_as_the_router_is_disposed_hears_a_disconnect_error()
    {
        var thrown = new List<Exception>();

        Start();
        _transport.Open(First);
        NotifierOf(async (request, response) =>
        {
            var stopped = new TaskCompletionSource();

            using var registration = request.Signal.Register(() =>
            {
                stopped.SetResult();
            });

            await stopped.Task;

            try
            {
                await response.RegisterNotification();
            }
            catch (Exception reason)
            {
                thrown.Add(reason);
            }

            throw new InvalidOperationException("stopped");
        });

        Deliver(First, SubscribingOf(1));
        await Settle();
        Router.Dispose();
        await Settle();

        Assert.IsType<DisconnectException>(Assert.Single(thrown));
        Assert.Empty(await SubscribedTo(News));
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task Unsubscribe_takes_a_connection_s_own_subscription_away_by_its_call_id_and_no_other_s()
    {
        Start();
        _transport.Open(First);
        _transport.Open(Second);
        NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });
        Deliver(First, SubscribingOf(11));
        await Settle();

        Assert.False(await Router.Unsubscribe(new CallAddress(11, Second)).WaitAsync(Patience, Cancelled));
        Assert.False(await Router.Unsubscribe(new CallAddress(13, First)).WaitAsync(Patience, Cancelled));
        Assert.True(await Router.Unsubscribe(new CallAddress(11, First)).WaitAsync(Patience, Cancelled));
        Assert.False(await Router.Unsubscribe(new CallAddress(11, First)).WaitAsync(Patience, Cancelled));

        // no notification follows it
        Assert.Empty(await SubscribedTo(News));
    }

    [Fact]
    public async Task DropSubscriptions_ends_each_established_subscription_with_a_failure_the_first_announcing_and_skips_a_call_in_flight()
    {
        var gone = new IOException("gone");
        var inFlight = new TaskCompletionSource();
        SessionToken? token = Token;

        Start(new RouterServerOptions
        {
            SessionTokenOf = (_) =>
            {
                return token;
            },
        });
        _transport.Open(First);
        _transport.Open(Second);
        NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });
        NotifierOf(
            (_, response) =>
            {
                return response.Answer("ok");
            },
            Other);
        NotifierOf(
            async (_, response) =>
            {
                await response.RegisterNotification();
                await inFlight.Task;
                await response.Answer("late");
            },
            Echo);

        Deliver(First, SubscribingOf(1));
        Deliver(First, SubscribingOf(3, procedure: Other));
        Deliver(Second, SubscribingOf(1));
        await Settle();
        Deliver(First, SubscribingOf(5, procedure: Echo));
        await Settle();
        _transport.Sent.Clear();
        token = null;

        await Router.DropSubscriptions(First, Failure.OfProtocol(ProtocolCode.SessionRequired)).WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(
            [
                (First, new FailureHeader { CallId = 1, Credential = Credential.None }),
                (First, new FailureHeader { CallId = 3 }),
            ],
            _transport.Sent.Select((entry) =>
            {
                return (entry.ConnectionHandle, entry.Envelope.Header);
            }));
        Assert.Equal(["first failure 1 SessionRequired", "first failure 3 SessionRequired"], SentSince());

        // the call in flight keeps its subscription, and gets its own answer alone
        Assert.Equal(["first 5"], await SubscribedTo(Echo));
        Assert.Equal(["second 1"], await SubscribedTo(News));
        Assert.Empty(await SubscribedTo(Other));

        inFlight.SetResult();
        await Settle();

        Assert.Equal(["first result 5 late"], SentSince());

        // a failure that cannot go out is reported, and the subscription goes all the same
        _transport.SendErrors[Second] = gone;
        await Router.DropSubscriptions(Second, Failure.OfProtocol(ProtocolCode.SessionRequired)).WaitAsync(Patience, Cancelled);
        await Settle();
        _transport.SendErrors.Clear();

        Assert.Equal(["gone second"], Reported());
        Assert.Empty(await SubscribedTo(News));
    }

    [Fact]
    public async Task A_server_does_not_subscribe_it_notifies()
    {
        var notification = new StandingNotification(News);

        Start();

        Assert.False(Router.HasNotification(notification));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return Router.RegisterNotification(notification).WaitAsync(Patience, Cancelled);
        });
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return Router.UnregisterNotification(notification).WaitAsync(Patience, Cancelled);
        });
    }

    [Fact]
    public async Task Dispose_lets_go_of_the_transport_rejects_what_waits_forgets_every_connection_and_sends_nothing_more()
    {
        Start();
        _transport.Open(First);

        var news = NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });

        Deliver(First, SubscribingOf(1));
        await Settle();

        var waiting = Router.Request(ReadOnlyMemory<byte>.Empty, CommandOf(First));

        await Settle();
        Router.Dispose();
        _transport.Sent.Clear();

        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return waiting.WaitAsync(Patience, Cancelled);
        });
        Assert.Empty(await SubscribedTo(News));
        Assert.False(_transport.IsFollowed);

        // an envelope now reaches nothing, and nothing goes out
        Deliver(First, SubscribingOf(3));
        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return Router.Request(ReadOnlyMemory<byte>.Empty, CommandOf(First)).WaitAsync(Patience, Cancelled);
        });

        // nor does a resolver still at work subscribe a connection nothing would clean
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return Router.Subscribe(new AnswerTarget(
                First,
                new RequestHeader { CallId = 5, ServiceId = 2, ProcedureId = 5, OpensSubscription = true })).WaitAsync(Patience, Cancelled);
        });
        await Settle();

        Assert.Empty(_transport.Sent);
        Assert.Empty(_errors);
    }

    // debugging 5.1
    [Fact]
    public async Task Tells_debug_each_envelope_with_its_connection_and_a_copy_of_its_header_without_its_token()
    {
        var seen = new List<(DebugDirection Direction, TracedEnvelope Envelope)>();

        Start(new RouterServerOptions
        {
            SessionTokenOf = (_) =>
            {
                return Token;
            },
        });
        EchoOf((_, response) =>
        {
            return response.Answer("ok");
        });
        Router.Debug += (direction, envelope) =>
        {
            seen.Add((direction, envelope));
        };

        Deliver(First, RequestOf(9));
        await Settle();

        Assert.Equal(
            [
                (DebugDirection.Rx, new TracedEnvelope(First, new RequestHeader { CallId = 9, ServiceId = 2, ProcedureId = 1 })),
                (DebugDirection.Tx, new TracedEnvelope(First, new ResultHeader { CallId = 9, Credential = Credential.Opaque() })),
            ],
            seen);
        Assert.Equal(new ResultHeader { CallId = 9, Credential = Token }, _transport.Sent[0].Envelope.Header);
    }

    // a scripted client and server linked in memory
    [Fact]
    public async Task A_client_and_a_server_ask_answer_subscribe_notify_unsubscribe_and_command_each_other_over_a_link()
    {
        var unsubscribed = new List<string>();
        var heard = new List<string>();
        var dropped = new List<Procedure>();
        var told = new List<(DebugDirection Direction, EnvelopeKind Kind, uint CallId, CredentialScheme? Scheme)>();
        var asked = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var ping = Echo with { ProcedureId = 40, ProcedureName = "ping" };
        var clientEnd = new ClientEnd(_transport);
        INotificationResolver<string>? news = null;

        Start(new RouterServerOptions
        {
            SessionTokenOf = (_) =>
            {
                return Token;
            },
        });
        _transport.Peer = clientEnd;

        using var client = new RouterClient(clientEnd, new RouterClientOptions { ResolverScheduler = _scheduler, Scheduler = _scheduler });

        var clientServices = new ServiceManager(client);

        client.Debug += (direction, envelope) =>
        {
            var credential = envelope.Header switch
            {
                RequestHeader request => request.Credential,
                ResultHeader result => result.Credential,
                FailureHeader failure => failure.Credential,
                _ => null,
            };

            told.Add((direction, envelope.Header.Kind, envelope.Header.CallId, credential?.Scheme));
        };
        _transport.Open(First);
        EchoOf((request, response) =>
        {
            asked.TrySetResult(request.ConnectionHandle);

            return response.Answer(request.Payload.ToUpperInvariant());
        });
        news = NotifierOf(async (_, response) =>
        {
            await response.Answer((await response.RegisterNotification()).ToString(CultureInfo.InvariantCulture));

            // the state as it is now, right behind the answer
            await news!.Notify("first");
        });

        Services.GetRequestResolver(UnsubscribeProcedure, new RequestResolverDependencies<string, string> { Serializer = Text })(async (request, response) =>
        {
            var callId = uint.Parse(request.Payload, CultureInfo.InvariantCulture);
            var isHeld = await Router.Unsubscribe(new CallAddress(callId, request.ConnectionHandle));

            await response.Answer(isHeld.ToString(CultureInfo.InvariantCulture));
        });
        clientServices.GetCommandResolver(ping, new RequestResolverDependencies<string, string> { Serializer = Text })((_, response) =>
        {
            return response.Answer("pong");
        });

        // the client asks, the server answers, announcing the session it gives
        Assert.Equal(
            "HI",
            await clientServices.GetRequest(Echo, new RequestDependencies<string, string> { Serializer = Text })("hi").WaitAsync(Patience, Cancelled));
        Assert.Equal(Token, client.SessionToken);

        // the client subscribes, the server notifies it: right behind the answer, and after
        var unsubscribe = clientServices.GetRequest(UnsubscribeProcedure, new RequestDependencies<string, string> { Serializer = Text });
        var notification = clientServices.GetNotification(
            News,
            new NotificationDependencies<string, string, string>
            {
                Serializer = Text,
                Unsubscribe = async (callId, response) =>
                {
                    unsubscribed.Add($"{callId} {response} {await unsubscribe(callId.ToString(CultureInfo.InvariantCulture))}");
                },
            });

        var registration = await notification.Register("subscribe", (payload) =>
        {
            heard.Add(payload);

            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);

        await news.Notify("flash").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["first", "flash"], heard);

        // the server asks the client, naming its connection, on an even call id
        Assert.Equal(
            "pong",
            await Services.GetCommand(ping, new RequestDependencies<string, string> { Serializer = Text }).To(await asked.Task.WaitAsync(Patience, Cancelled))("ping").WaitAsync(Patience, Cancelled));

        // unsubscribed at the server, by the call id that subscribed, by the time it is taken away
        await registration.Unregister().WaitAsync(Patience, Cancelled);

        Assert.Equal(["3 3 True"], unsubscribed);
        Assert.Empty(await SubscribedTo(News));
        Assert.Contains((DebugDirection.Rx, EnvelopeKind.Request, 2u, (CredentialScheme?)null), told);

        // announced once, on the first answer
        Assert.Equal(
            [(DebugDirection.Rx, EnvelopeKind.Result, 1u, (CredentialScheme?)CredentialScheme.Opaque)],
            told.Where((entry) =>
            {
                return entry.Scheme is not null;
            }));

        // a subscription again, which the connection takes away with it
        clientServices.Dropped += (procedure, _) =>
        {
            dropped.Add(procedure);
        };
        await notification.Register("subscribe", (_) =>
        {
            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);
        Assert.Equal(["first 7"], await SubscribedTo(News));

        clientEnd.Closed();
        _transport.Closed(First);
        await Settle();

        Assert.Equal([News], dropped);
        Assert.Empty(await SubscribedTo(News));
    }

    [Fact]
    public async Task Sends_one_notification_per_credit_and_queues_the_others_the_latest_of_a_key_in_its_place()
    {
        var news = StartPaced();

        Deliver(First, PacedOf(3));
        await Settle();

        Assert.Equal(["first result 3 ok"], SentSince());

        // each settles once queued, the transport having nothing of it
        await news.Notify("7 a", new NotifyOptions { Key = 7 }).WaitAsync(Patience, Cancelled);
        await news.Notify("7 b", new NotifyOptions { Key = 7 }).WaitAsync(Patience, Cancelled);
        await news.Notify("9 a", new NotifyOptions { Key = 9 }).WaitAsync(Patience, Cancelled);
        await news.Notify("event").WaitAsync(Patience, Cancelled);
        await news.Notify("7 c", new NotifyOptions { Key = 7 }).WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["first notification 3 7 a"], SentSince());
        Assert.Equal((1L, 3L), await Queued());

        Deliver(First, PacedCreditOf(3, 3));
        await Settle();

        Assert.Equal(["first notification 3 7 c", "first notification 3 9 a"], SentSince());

        // a credit that came late, and a transfer's on the same call id, let nothing go
        Deliver(First, PacedCreditOf(3, 2));
        Deliver(First, new Envelope { Header = new CreditHeader { CallId = 3, CreditEnd = 100 } });
        await Settle();

        Assert.Empty(SentSince());

        Deliver(First, PacedCreditOf(3, 5));
        await Settle();
        await news.Notify("after").WaitAsync(Patience, Cancelled);
        await news.Notify("past").WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["first notification 3 event", "first notification 3 after"], SentSince());
        Assert.Equal((1L, 1L), await Queued());
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task Paces_no_subscription_that_did_not_ask_beside_one_that_did()
    {
        string[] words = ["a", "b", "c"];
        var news = StartPaced();

        Deliver(First, PacedOf(3));
        Deliver(Second, SubscribingOf(3));
        await Settle();
        SentSince();

        foreach (var word in words)
        {
            await news.Notify(word).WaitAsync(Patience, Cancelled);
        }

        await Settle();

        Assert.Equal(
            ["first notification 3 a", "second notification 3 a", "second notification 3 b", "second notification 3 c"],
            SentSince());

        _activity.Clear();
        Deliver(First, PacedCreditOf(3, 2));
        await Settle();

        // a notification the credit let go is one sent, as any
        Assert.Equal(["first notification 3 b"], SentSince());
        Assert.Equal(["Notification first"], _activity);
    }

    [Fact]
    public async Task Drops_in_silence_a_credit_for_no_subscription_paced_which_may_have_crossed_its_end()
    {
        StartPaced();
        Deliver(Second, SubscribingOf(3));
        await Settle();
        SentSince();

        Deliver(First, PacedCreditOf(9, 4));
        Deliver(Second, PacedCreditOf(3, 4));
        await Settle();

        Assert.Empty(SentSince());
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task Ends_an_established_subscription_whose_queue_goes_past_its_bounds_and_sends_it_nothing_after()
    {
        string[] words = ["a", "b", "c", "d"];
        var news = StartPaced(new PacingLimits { MaximumQueuedNotifications = 2 });

        Deliver(First, PacedOf(3));
        Deliver(Second, PacedOf(5));
        await Settle();
        SentSince();

        foreach (var word in words)
        {
            await news.Notify(
                word,
                new NotifyOptions
                {
                    Filter = (subscriber) =>
                    {
                        return subscriber.ConnectionHandle == First;
                    },
                }).WaitAsync(Patience, Cancelled);
        }

        await Settle();

        Assert.Equal("the notifications queued for call 3 went past their bounds", _transport.Sent[^1].Envelope.Failure?.Detail);
        Assert.Equal(["first notification 3 a", "first failure 3 CapacityExceeded"], SentSince());
        Assert.Equal((0L, 0L), await Queued());

        // the other paced connection keeps its subscription, and its credit
        await news.Notify("e").WaitAsync(Patience, Cancelled);
        Deliver(First, PacedCreditOf(3, 10));
        await Settle();

        Assert.Equal(["second notification 5 e"], SentSince());
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task Answers_with_the_failure_a_call_in_flight_whose_queue_goes_past_its_bounds_and_hands_its_place_over()
    {
        string[] words = ["a", "b", "c"];
        var news = StartPaced(new PacingLimits { MaximumQueuedNotifications = 1 });

        // the holder, in flight; then one answered meanwhile, which waits for its place
        Deliver(First, PacedOf(3, "hold"));
        Deliver(First, PacedOf(5));
        await Settle();

        Assert.Equal(["first result 5 ok"], SentSince());

        foreach (var word in words)
        {
            await news.Notify(word).WaitAsync(Patience, Cancelled);
        }

        await Settle();

        Assert.Equal(["first notification 3 a", "first failure 3 CapacityExceeded"], SentSince());

        // the one that waited took the place, paced as it asked
        await news.Notify("d").WaitAsync(Patience, Cancelled);
        await news.Notify("e").WaitAsync(Patience, Cancelled);
        _released.SetResult();
        await Settle();

        // the holder's own answer goes nowhere: its call was answered
        Assert.Equal(["first notification 5 d"], SentSince());

        // the place is its own: its credit lets go what it queued
        Deliver(First, PacedCreditOf(5, 2));
        await Settle();

        Assert.Equal(["first notification 5 e"], SentSince());
        Assert.Empty(_errors);
    }

    // debugging 4.2
    [Fact]
    public async Task Tells_the_failure_its_router_answered_in_the_resolver_s_place()
    {
        var news = StartPaced(new PacingLimits { MaximumQueuedNotifications = 1 });

        // the steps of the call in flight: their direction, what came in and went out, and why
        var told = new List<(DebugDirection Direction, object? Rx, object? Tx, (ProtocolCode, string, RouterSide?)? Error)>();

        Services.Debug += (error, step) =>
        {
            if (step.CallId == 3)
            {
                told.Add((
                    step.Direction,
                    step.Rx,
                    step.Tx,
                    error is FailureException failure ? ((ProtocolCode)failure.Failure.Code, failure.Failure.Detail, failure.Side) : null));
            }
        };
        Deliver(First, PacedOf(3, "hold"));
        await Settle();

        foreach (var word in new[] { "a", "b", "c" })
        {
            await news.Notify(word).WaitAsync(Patience, Cancelled);
        }

        _released.SetResult();
        await Settle();

        // its resolver's answer goes nowhere, told once with the failure that went in its place
        Assert.Equal(["first notification 3 a", "first failure 3 CapacityExceeded"], SentSince());
        Assert.Equal(
            [
                (DebugDirection.Rx, "hold", null, null),
                (DebugDirection.Tx, "hold", "ok", (ProtocolCode.CapacityExceeded, "the notifications queued for call 3 went past their bounds", RouterSide.Server)),
            ],
            told);
        Assert.Empty(_errors);
    }

    // debugging 4.2; spec 11.10
    [Fact]
    public async Task Tells_once_with_the_failure_its_router_answered_in_its_place_an_answer_given_behind_notifications_that_went_past_their_bounds()
    {
        string[] words = ["a", "b", "c"];

        Start(new RouterServerOptions { Pacing = new PacingLimits { MaximumQueuedNotifications = 1 } });
        _transport.Open(First);

        // the steps of the call: their direction, what went out, and why
        var told = new List<(DebugDirection Direction, object? Tx, ProtocolCode? Error)>();

        Services.Debug += (error, step) =>
        {
            if (step.CallId == 3)
            {
                lock (told)
                {
                    told.Add((step.Direction, step.Tx, error is FailureException failure ? (ProtocolCode)failure.Failure.Code : null));
                }
            }
        };

        INotificationResolver<string>? news = null;

        // its resolver subscribes, sends three notifications past a queue of one without waiting on
        // them, then answers, all in its own flow
        news = NotifierOf(async (request, response) =>
        {
            await response.RegisterNotification();

            foreach (var word in words)
            {
                _ = news!.Notify(word);
            }

            await response.Answer("ok");
        });
        Deliver(First, PacedOf(3, "hold"));
        await Settle();
        await Settle();

        // its answer goes nowhere, told once with the failure that went in its place
        Assert.Equal(["first notification 3 a", "first failure 3 CapacityExceeded"], SentSince());

        lock (told)
        {
            Assert.Equal(
                [
                    (DebugDirection.Rx, null, null),
                    (DebugDirection.Tx, "ok", ProtocolCode.CapacityExceeded),
                ],
                told);
        }
    }

    [Fact]
    public async Task Reports_the_failure_it_could_not_send_a_call_in_flight_whose_queue_went_past_its_bounds()
    {
        var gone = new IOException("gone");
        var news = StartPaced(new PacingLimits { MaximumQueuedNotifications = 1 });

        Deliver(First, PacedOf(3, "hold"));
        await Settle();
        await news.Notify("a").WaitAsync(Patience, Cancelled);
        await news.Notify("b").WaitAsync(Patience, Cancelled);
        await Settle();
        _transport.SendErrors[First] = gone;
        await news.Notify("c").WaitAsync(Patience, Cancelled);
        _released.SetResult();
        await Settle();
        _transport.SendErrors.Clear();

        Assert.Equal("first failure 3 CapacityExceeded", SentSince()[^1]);
        Assert.Contains((gone, First), _errors);

        // no subscription remains on the call: a credit lets nothing go, and nothing hears a notification
        Deliver(First, PacedCreditOf(3, 10));
        await Settle();

        Assert.Empty(SentSince());
        Assert.Empty(await SubscribedTo(News));
    }

    [Fact]
    public async Task Paces_a_call_handed_its_place_as_its_own_request_asked_whatever_its_holder_asked()
    {
        string[] words = ["a", "b"];

        Start();
        _transport.Open(First);
        _transport.Open(Second);

        var news = NotifierOf(async (request, response) =>
        {
            await response.RegisterNotification();

            if (request.Payload == "hold")
            {
                await _released.Task;
                await response.Fail(Failure.OfApplication(1));

                return;
            }

            await response.Answer("ok");
        });

        // on the first, a paced holder and a waiter that is not; on the second, the other way round
        Deliver(First, PacedOf(1, "hold"));
        Deliver(First, SubscribingOf(3, "subscribe"));
        Deliver(Second, SubscribingOf(1, "hold"));
        Deliver(Second, PacedOf(3, "subscribe"));
        await Settle();

        // the first's holder fails, the second's is cancelled: each hands its place over
        Deliver(Second, CancelOf(1));
        await Settle();
        _released.SetResult();
        await Settle();
        _transport.Sent.Clear();

        foreach (var word in words)
        {
            await news.Notify(word).WaitAsync(Patience, Cancelled);
        }

        await Settle();

        // the second's handed over first, so notified first
        Assert.Equal(["second notification 3 a", "first notification 3 a", "first notification 3 b"], SentSince());
    }

    [Fact]
    public async Task DropSubscriptions_ends_the_established_and_the_waiting_never_one_in_flight_and_no_call_waits_after()
    {
        StartHolding(Outcome.Answer);
        NotifierOf(
            (_, response) =>
            {
                return response.Answer("ok");
            },
            Other);
        Deliver(First, SubscribingOf(5, procedure: Other));
        await Settle();
        _transport.Sent.Clear();

        await Router.DropSubscriptions(First, Failure.OfProtocol(ProtocolCode.SessionRequired)).WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(["first failure 5 SessionRequired", "first failure 3 SessionRequired"], SentSince());

        // the holder, left to its own answer, keeps its place
        _released.SetResult();
        await Settle();

        Assert.Equal(["first result 1 held"], SentSince());
        Assert.Equal(["first 1"], await SubscribedTo(News));
        Assert.Empty(await SubscribedTo(Other));
    }

    // a handle opened again finds no call of the connection that closed waiting
    [Fact]
    public async Task A_connection_that_closes_takes_its_calls_in_flight_and_waiting_away()
    {
        StartHolding(Outcome.Fail);
        await Settle();
        _transport.Closed(First);
        _transport.Open(First);

        // a new holder, on the call id of the one that went with its connection
        Deliver(First, SubscribingOf(1, "hold"));
        await Settle();
        _released.SetResult();
        await Settle();

        Assert.Equal(["first failure 1 1"], SentSince().Where((sent) =>
        {
            return sent.Contains("failure", StringComparison.Ordinal);
        }));
        Assert.Empty(await SubscribedTo(News));
    }

    // how the call that holds a place answers, or that it waits for its cancel
    private enum Outcome
    {
        Answer,
        Fail,
        Cancel,
    }

    // a resolver as the router takes it, its payload still encoded, which admits every request
    private sealed class RawResolver(Procedure procedure, Func<RequestResolverProps, Task> handle) : IRequestResolver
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

        // what its admission refuses every request with; none admits each
        public Failure? Refusal { get; init; }

        // what its admission does before it answers
        public Action? OnAdmit { get; init; }

        public Failure? Admit(AdmissionRequest request)
        {
            OnAdmit?.Invoke();

            return Refusal;
        }

        public Task Handle(RequestResolverProps props)
        {
            return handle(props);
        }
    }

    // a notification as a client's router would hold it, which nothing triggers, and what dropped it
    private sealed class StandingNotification(Procedure procedure) : INotificationLike
    {
        public List<Failure?> Dropped { get; } = [];

        public Procedure Procedure
        {
            get
            {
                return procedure;
            }
        }

        public int? Window
        {
            get
            {
                return null;
            }
        }

        public Task<IReadOnlyList<Exception>> Trigger(ReadOnlyMemory<byte> payload)
        {
            return Task.FromResult<IReadOnlyList<Exception>>([]);
        }

        public void Drop(Failure? failure)
        {
            Dropped.Add(failure);
        }
    }

    // text, in UTF-8, either way; a notification through the runtime's text codec, which refuses a
    // surrogate alone
    private sealed class TextPayloads : INotificationSerializerServer<string, string, string>, INotificationSerializerClient<string, string, string>
    {
        public string Decode(ReadOnlyMemory<byte> request)
        {
            return TextOf(request);
        }

        public ReadOnlyMemory<byte> Encode(string response)
        {
            return BytesOf(response);
        }

        public ReadOnlyMemory<byte> EncodeNotification(string notification)
        {
            return Payloads.WriteText(notification);
        }

        public string DecodeNotification(ReadOnlyMemory<byte> notification)
        {
            return TextOf(notification);
        }
    }

    // text, in UTF-8, either way, which reads no empty payload
    private sealed class NonEmptyText(Action<ReadOnlyMemory<byte>>? decoded = null) : IRequestSerializerServer<string, string>
    {
        public string Decode(ReadOnlyMemory<byte> request)
        {
            decoded?.Invoke(request);

            if (request.IsEmpty)
            {
                throw new FormatException("no text");
            }

            return TextOf(request);
        }

        public ReadOnlyMemory<byte> Encode(string response)
        {
            return BytesOf(response);
        }
    }

    // a client's end of a connection linked in memory to the server's transport, as the first
    private sealed class ClientEnd(ScriptedTransport server) : IRouterClientTransport
    {
        // its router paused and resumed it, which hands what it hands all the same: no test of
        // this one's reaches a bound
        public void Pause()
        {
        }

        public void Resume()
        {
        }

        // the link's, which its server end runs on
        public TimeProvider Clock
        {
            get
            {
                return server.Clock;
            }
        }

        public event Action<TransportMessage>? Message;

        public event Action<bool, bool>? Close;

        // in memory, it never leaves the machine
        public bool IsSecure
        {
            get
            {
                return true;
            }
        }

        public void Deliver(ReadOnlyMemory<byte> bytes)
        {
            Message?.Invoke(new TransportMessage(bytes.ToArray(), false));
        }

        public void Closed()
        {
            Close?.Invoke(false, false);
        }

        public Task Send(TransportMessage message)
        {
            var bytes = message.Bytes;

            server.Deliver(First, bytes.ToArray());

            return Task.CompletedTask;
        }
    }

    // a transport of connections a test opens, delivers to and closes, which records each envelope
    // handed to it, read as a client reads it — one it fails to send too
    private sealed class ScriptedTransport : IRouterServerTransport
    {
        public TimeProvider Clock { get; set; } = TimeProvider.System;

        public event Action<string>? Connection;

        public event Action<TransportMessage, string>? Message;

        public event Action<bool, string>? Close;

        public List<(string ConnectionHandle, Envelope Envelope)> Sent { get; } = [];

        // what a send to each connection fails with, while set
        public Dictionary<string, Exception> SendErrors { get; } = [];

        // what the next send waits on, when set: it settles as the test settles it
        public TaskCompletionSource? Pending { get; set; }

        // called with each envelope as it is handed over, before its send settles
        public Action<string, Envelope>? OnSend { get; set; }

        // the client's end each send also goes to, when linked
        public ClientEnd? Peer { get; set; }

        // the connections that carry no request of the server's, while listed
        public HashSet<string> OneWay { get; } = [];

        // what each member that says something of a connection throws as it is asked, while set: an
        // application's transport that breaks
        public Dictionary<string, Exception> AskErrors { get; } = [];

        // whether it names the procedures its connections take, read as its router is built
        public bool IsNaming { get; set; }

        // the connections whose transport carries no credential beside an envelope, and those not
        // secure, while listed: in process, every other does, and is
        public HashSet<string> Uncarrying { get; } = [];

        public HashSet<string> InTheClear { get; } = [];

        // what its transport carried beside each envelope sent, in order
        public List<string?> Carried { get; } = [];

        // whether the router still follows its events
        public bool IsFollowed
        {
            get
            {
                return Connection is not null || Message is not null || Close is not null;
            }
        }

        // each pause and resume its router asked of it, by connection, and what each connection holds
        public List<string> Paces { get; } = [];

        // whether each pause and resume throws once done, while set: an application's transport
        // that breaks
        public bool IsPacingBroken { get; set; }

        // where what it held is handed on once resumed, a step of its own: the thread pool unless a
        // test gives its router's scheduler, so what it hands is settled with the rest
        public Action<Action> Later { get; set; } = (step) =>
        {
            ThreadPool.QueueUserWorkItem((_) =>
            {
                step();
            });
        };

        private Dictionary<string, TransportHold<TransportMessage>> Holds { get; } = [];

        public void Open(string connectionHandle)
        {
            Connection?.Invoke(connectionHandle);
        }

        // whether its router paused a connection, and what it holds of it
        public bool IsPaused(string connectionHandle)
        {
            return HoldOf(connectionHandle).IsPaused;
        }

        public int HeldOf(string connectionHandle)
        {
            return HoldOf(connectionHandle).Count;
        }

        // * a connection its router paused holds what a test delivers, in order, until resumed
        public void Pause(string connectionHandle)
        {
            lock (Paces)
            {
                Paces.Add($"pause {NameOf(connectionHandle)}");
            }

            HoldOf(connectionHandle).Pause();

            if (IsPacingBroken)
            {
                throw new InvalidOperationException("no pause");
            }
        }

        public void Resume(string connectionHandle)
        {
            lock (Paces)
            {
                Paces.Add($"resume {NameOf(connectionHandle)}");
            }

            var hold = HoldOf(connectionHandle);

            if (hold.Resume())
            {
                Later(() =>
                {
                    while (hold.TryTake(out var message))
                    {
                        Message?.Invoke(message, connectionHandle);
                    }
                });
            }

            if (IsPacingBroken)
            {
                throw new InvalidOperationException("no resume");
            }
        }

        private TransportHold<TransportMessage> HoldOf(string connectionHandle)
        {
            lock (Holds)
            {
                if (!Holds.TryGetValue(connectionHandle, out var hold))
                {
                    hold = new TransportHold<TransportMessage>();
                    Holds[connectionHandle] = hold;
                }

                return hold;
            }
        }

        // what a test delivers: handed on at once, or held while its connection is paused
        private void Hand(TransportMessage message, string connectionHandle)
        {
            if (HoldOf(connectionHandle).Offer(message))
            {
                Message?.Invoke(message, connectionHandle);
            }
        }

        public void Closed(string connectionHandle)
        {
            Close?.Invoke(false, connectionHandle);
        }

        public void Deliver(string connectionHandle, byte[] bytes)
        {
            Hand(new TransportMessage(bytes, false), connectionHandle);
        }

        public void DeliverText(string connectionHandle, string text)
        {
            Hand(new TransportMessage(Encoding.UTF8.GetBytes(text), true), connectionHandle);
        }

        // an envelope, with the address and the port its transport hands beside it
        public void DeliverFrom(string connectionHandle, (byte[] Bytes, string Address, int Port) message)
        {
            Hand(new TransportMessage(message.Bytes, false) { ClientAddress = new ClientAddress.Ip(message.Address), Port = message.Port }, connectionHandle);
        }

        // an envelope, with what its transport carried beside it, and the address and the port it
        // hands beside it
        public void CarryingFrom(string connectionHandle, (byte[] Bytes, string Carried, (string Address, int Port) From) message)
        {
            Hand(
                new TransportMessage(message.Bytes, false) { Credential = message.Carried, ClientAddress = new ClientAddress.Ip(message.From.Address), Port = message.From.Port },
                connectionHandle);
        }

        // an envelope, with what its transport carried beside it
        public void Carrying(string connectionHandle, (byte[] Bytes, string Carried) message)
        {
            Hand(new TransportMessage(message.Bytes, false) { Credential = message.Carried }, connectionHandle);
        }

        public bool IsTwoWay(string connectionHandle)
        {
            Asked(nameof(IsTwoWay));

            return !OneWay.Contains(connectionHandle);
        }

        public bool NamesProcedures()
        {
            return IsNaming;
        }

        public bool TakesProcedure(string connectionHandle, ProcedureAddress address)
        {
            Asked(nameof(TakesProcedure));

            return true;
        }

        private void Asked(string member)
        {
            if (AskErrors.TryGetValue(member, out var broken))
            {
                throw broken;
            }
        }

        public bool CarriesCredential(string connectionHandle)
        {
            Asked(nameof(CarriesCredential));

            return !Uncarrying.Contains(connectionHandle);
        }

        public bool IsSecure(string connectionHandle)
        {
            Asked(nameof(IsSecure));

            return !InTheClear.Contains(connectionHandle);
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            var bytes = message.Bytes;

            Carried.Add(message.Credential);

            var copy = bytes.ToArray();
            var envelope = EnvelopeCodec.ReadEnvelope(
                copy,
                new EnvelopeReadOptions { Side = RouterSide.Client, MaximumEnvelopeBytes = int.MaxValue })!;

            Sent.Add((connectionHandle, envelope));
            OnSend?.Invoke(connectionHandle, envelope);

            if (Pending is { } pending)
            {
                Pending = null;

                return pending.Task;
            }

            if (SendErrors.TryGetValue(connectionHandle, out var reason))
            {
                return Task.FromException(reason);
            }

            Peer?.Deliver(copy);

            return Task.CompletedTask;
        }
    }

    // spec 9.1; debugging 9.1 and 9.3: the scheduler held, so each step comes before the call's turn
    [Theory]
    [InlineData("dispose cancel", true)]
    [InlineData("dispose cancel dispose", true)]
    [InlineData("cancel dispose", false)]
    [InlineData("cancel dispose dispose", false)]
    public async Task A_call_whose_signal_ends_after_its_router_s_dispose_and_before_its_turn_fails_as_disposed_and_one_whose_signal_ended_before_that_dispose_as_cancelled(string steps, bool isDisposed)
    {
        var registry = new MetricsRegistry();
        var transport = new ScriptedTransport { Clock = _time };
        var loop = new SerialScheduler();
        using var router = new RouterServer(transport, new RouterServerOptions { MetricsRegistry = registry, Scheduler = loop });

        transport.Open(First);

        var series = router.DeclareRequester(Echo);
        var request = CommandOf(First) with { Series = series };
        using var ending = new CancellationTokenSource();
        using var gate = new ManualResetEventSlim();

        router.Post(() =>
        {
            gate.Wait(Patience, Cancelled);
        });

        var waiting = router.Request(BytesOf("x"), request with { Options = request.Options with { CancellationToken = ending.Token } });

        void Take(string step)
        {
            if (step == "cancel")
            {
                ending.Cancel();
            }
            else
            {
                router.Dispose();
            }
        }

        foreach (var step in steps.Split(' '))
        {
            Take(step);
        }

        gate.Set();

        var ended = await Assert.ThrowsAnyAsync<Exception>(() =>
        {
            return waiting.WaitAsync(Patience, Cancelled);
        });

        // * past every bound a side gives a send (spec 15.12)
        _time.Advance(TimeSpan.FromSeconds(5));
        await loop.WhenIdle();

        if (isDisposed)
        {
            Assert.Equal("the router was disposed before the answer", Assert.IsType<DisconnectException>(ended).Message);
            Assert.Contains(CountedOf((registry, "echo")), (line) =>
            {
                return line.Contains("rpc_status_code=\"closed\"} 1", StringComparison.Ordinal);
            });

            return;
        }

        Assert.IsAssignableFrom<OperationCanceledException>(ended);
        Assert.Empty(transport.Sent);
        Assert.DoesNotContain(CountedOf((registry, "echo")), (line) =>
        {
            return line.Contains("started_total{} 1", StringComparison.Ordinal);
        });
    }

    // spec 9.1; debugging 9.1 and 9.3: the scheduler held, so its token is cancelled before its turn
    [Fact]
    public async Task A_command_whose_signal_ends_before_its_turn_goes_nowhere_and_counts_nothing()
    {
        var registry = new MetricsRegistry();
        var transport = new ScriptedTransport { Clock = _time };
        var loop = new SerialScheduler();
        using var router = new RouterServer(transport, new RouterServerOptions { MetricsRegistry = registry, Scheduler = loop });
        using var ending = new CancellationTokenSource();
        using var gate = new ManualResetEventSlim();

        transport.Open(First);

        var request = CommandOf(First) with { Series = router.DeclareRequester(Echo) };

        router.Post(() =>
        {
            gate.Wait(Patience, Cancelled);
        });

        var waiting = router.Request(BytesOf("x"), request with { Options = request.Options with { CancellationToken = ending.Token } });

        await ending.CancelAsync();
        gate.Set();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return waiting.WaitAsync(Patience, Cancelled);
        });

        // * past every bound a side gives a send (spec 15.12)
        _time.Advance(TimeSpan.FromSeconds(5));
        await loop.WhenIdle();
        Assert.Empty(transport.Sent);
        Assert.DoesNotContain(CountedOf((registry, "echo")), (line) =>
        {
            return line.Contains("started_total", StringComparison.Ordinal) && line.EndsWith(" 1", StringComparison.Ordinal);
        });
    }

    // spec 9.1: its token ended first, though a callback registered after the call's is run ahead of it
    [Fact]
    public async Task A_command_under_way_whose_signal_s_own_listener_disposes_of_its_router_ends_as_cancelled()
    {
        var registry = new MetricsRegistry();
        var transport = new ScriptedTransport { Clock = _time };
        var loop = new SerialScheduler();
        using var router = new RouterServer(transport, new RouterServerOptions { MetricsRegistry = registry, Scheduler = loop });
        using var ending = new CancellationTokenSource();

        transport.Open(First);

        var request = CommandOf(First) with { Series = router.DeclareRequester(Echo) };

        var waiting = router.Request(BytesOf("x"), request with { Options = request.Options with { CancellationToken = ending.Token } });

        await loop.WhenIdle();
        Assert.Single(transport.Sent);

        using var disposing = ending.Token.Register(router.Dispose);

        await ending.CancelAsync();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return waiting.WaitAsync(Patience, Cancelled);
        });
        Assert.Contains(CountedOf((registry, "echo")), (line) =>
        {
            return line.Contains("rpc_status_code=\"cancelled\"} 1", StringComparison.Ordinal);
        });
        // its peer told, as of any call cancelled (spec 10.1)
        Assert.Equal([EnvelopeKind.Request, EnvelopeKind.Cancel], transport.Sent.Select((sent) =>
        {
            return sent.Envelope.Kind;
        }));
    }

    // spec 9.1; debugging 9.7: what comes first ends the command, though the close lets go of it in a
    // later turn; the scheduler held, so each step comes before that turn
    [Theory]
    [InlineData("close, cancel", true)]
    [InlineData("close, cancel, dispose", true)]
    [InlineData("cancel, close", false)]
    [InlineData("cancel, close, dispose", false)]
    public async Task A_command_whose_signal_ends_after_its_connection_closed_fails_as_closed_and_one_whose_signal_ended_before_as_cancelled(string steps, bool isClosed)
    {
        var registry = new MetricsRegistry();
        var transport = new ScriptedTransport { Clock = _time };
        var loop = new SerialScheduler();
        using var router = new RouterServer(transport, new RouterServerOptions { MetricsRegistry = registry, Scheduler = loop });
        using var ending = new CancellationTokenSource();
        using var gate = new ManualResetEventSlim();

        transport.Open(First);

        var request = CommandOf(First) with { Series = router.DeclareRequester(Echo) };
        var waiting = router.Request(BytesOf("x"), request with { Options = request.Options with { CancellationToken = ending.Token } });

        await loop.WhenIdle();
        Assert.Single(transport.Sent);
        router.Post(() =>
        {
            gate.Wait(Patience, Cancelled);
        });

        void Take(string step)
        {
            switch (step)
            {
                case "close":
                    transport.Closed(First);
                    break;
                case "dispose":
                    router.Dispose();
                    break;
                default:
                    ending.Cancel();
                    break;
            }
        }

        foreach (var step in steps.Split(", "))
        {
            Take(step);
        }

        gate.Set();

        var ended = await Assert.ThrowsAnyAsync<Exception>(() =>
        {
            return waiting.WaitAsync(Patience, Cancelled);
        });

        if (isClosed)
        {
            Assert.IsType<DisconnectException>(ended);
        }
        else
        {
            Assert.IsAssignableFrom<OperationCanceledException>(ended);
        }

        await loop.WhenIdle();
        Assert.Contains(CountedOf((registry, "echo")), (line) =>
        {
            return line.Contains(isClosed ? "rpc_status_code=\"closed\"} 1" : "rpc_status_code=\"cancelled\"} 1", StringComparison.Ordinal);
        });
    }

    // spec 9.1; debugging 9.3
    [Fact]
    public async Task A_call_whose_signal_had_ended_as_it_was_made_is_refused_behind_a_programmer_s_error_and_counts_nothing()
    {
        var registry = new MetricsRegistry();
        var transport = new ScriptedTransport { Clock = _time };
        var loop = new SerialScheduler();
        using var router = new RouterServer(transport, new RouterServerOptions { MetricsRegistry = registry, Scheduler = loop });

        transport.Open(First);

        var series = router.DeclareRequester(Echo);
        var request = CommandOf(First) with { Series = series };
        using var ended = new CancellationTokenSource();

        await ended.CancelAsync();

        var options = request.Options with { CancellationToken = ended.Token };

        // a credential no header of its request holds, whatever its payload
        await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return router.Request(BytesOf("x"), request with { Options = options with { Credential = Credential.Jwt(new string('a', 1_005)) } }).WaitAsync(Patience, Cancelled);
        });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return router.Request(BytesOf("x"), request with { Options = options }).WaitAsync(Patience, Cancelled);
        });
        _time.Advance(TimeSpan.FromSeconds(5));
        await loop.WhenIdle();
        Assert.Empty(transport.Sent);
        Assert.DoesNotContain(CountedOf((registry, "echo")), (line) =>
        {
            return line.Contains("started_total{} 1", StringComparison.Ordinal);
        });
    }
}
