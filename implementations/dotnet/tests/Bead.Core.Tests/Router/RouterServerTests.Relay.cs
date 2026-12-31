using System.Text.Json;

namespace Bead.Tests;

/// <summary>
/// <see cref="RouterServer"/> relaying: a request that names a destination goes on, as leg B, to a
/// device's router behind a client's router on a pipe, or to a connection of the relay's own, and
/// its answer comes back on leg A, as the TypeScript side's router-server tests show it. Every
/// router runs on the test's scheduler, so a test that settles it settles them all.
/// </summary>
public sealed partial class RouterServerTests
{
    // constants

    // the device behind the relay
    private const string DeviceHandle = "type=WS;ip=127.0.0.1;port=50100;ordinal=1";

    private static readonly Procedure Failing = new() { ServiceId = 2, ProcedureId = 2, ProcedureName = "failing", ServiceRevision = 3 };

    private static readonly Procedure Held = new() { ServiceId = 2, ProcedureId = 3, ProcedureName = "held", ServiceRevision = 3 };

    // requireSession, as a server gives it: a call in none is refused SESSION_REQUIRED
    private static readonly BeforeRequest RequiringSession = new(
        (request) =>
        {
            return request.Session is not null;
        },
        Failure.OfProtocol(ProtocolCode.SessionRequired));

    private static readonly RelayOptions Admitting = new()
    {
        BeforeRoute = new BeforeRequest((_) =>
        {
            return true;
        }),
    };

    // helpers

    // `request`, to `destinationId` behind the relay
    private static Envelope To(uint destinationId, Envelope request)
    {
        return new Envelope { Header = (RequestHeader)request.Header with { DestinationId = destinationId }, Payload = request.Payload };
    }

    // the kind of each envelope a pipe's client sent, as its server reads it
    private static List<EnvelopeKind> KindsOf(IEnumerable<byte[]> sent)
    {
        return [.. sent.Select((bytes) =>
        {
            return EnvelopeCodec.ReadEnvelope(bytes, new EnvelopeReadOptions { Side = RouterSide.Server, MaximumEnvelopeBytes = int.MaxValue })!.Kind;
        })];
    }

    // a device's router on a pipe, and a client's router to it — leg B — as the setup says: it
    // answers echo in upper case, fails failing with its code 21, and holds held until its signal is
    // cancelled
    private Device DeviceOf(Setup setup)
    {
        var pipe = new Pipe(DeviceHandle, setup.IsDeferred ? _scheduler : null) { Clock = setup.Clock ?? _time, IsSecure = setup.IsSecure };
        var device = new Device(
            pipe,
            (new RouterServer(
                pipe.Server,
                new RouterServerOptions { Limits = setup.DeviceLimits, ResolverScheduler = _scheduler, Scheduler = _scheduler }),
            new RouterClient(
                pipe.Client,
                new RouterClientOptions { Limits = setup.DeviceLimits, ResolverScheduler = _scheduler, Scheduler = _scheduler })));
        var services = new ServiceManager(device.Router);
        var answering = new RequestResolverDependencies<string, string> { Serializer = Text };

        services.GetRequestResolver(Echo, answering)((request, response) =>
        {
            return response.Answer(request.Payload.ToUpperInvariant());
        });
        services.GetRequestResolver(Failing, answering)((_, response) =>
        {
            return response.Fail(Failure.OfApplication(21, "nothing to echo"));
        });
        services.GetRequestResolver(Held, answering)(async (request, _) =>
        {
            var cancelled = new TaskCompletionSource();

            using var registration = request.Signal.Register(() =>
            {
                cancelled.SetResult();
            });

            await cancelled.Task;
            device.Aborted += 1;
        });
        pipe.Open();

        return device;
    }

    // a relay on the scripted transport — leg A, the first connection open — relaying as the setup
    // says, every request by default, with the device behind it at destination 7
    private Device StartRelayed(Setup? setup = null)
    {
        var given = setup ?? new Setup();
        var device = DeviceOf(given);

        Start(new RouterServerOptions
        {
            Relay = given.Relay,
            Limits = given.Limits,
            Clock = given.Clock,
            SessionOf = given.SessionOf,
            CredentialSchemes = given.CredentialSchemes,
        });
        _transport.Open(First);
        Router.RegisterDestination(device.ToDevice, new DestinationOptions { DestinationId = 7, Label = "the device" });

        return device;
    }

    // definition

    // spec 9.2
    [Fact]
    public async Task Relays_a_destination_s_SESSION_REQUIRED_unchanged_to_a_call_that_presented_OPAQUE()
    {
        using var device = StartRelayed(new Setup
        {
            SessionOf = (request, _) =>
            {
                return ValueTask.FromResult(CallSession.ConnectionSessionOf(request.Header.Credential, (Token, "leg A")));
            },
        });
        var signIn = Echo with { ProcedureId = 6, ProcedureName = "signIn" };
        var refusal = Failure.OfProtocol(ProtocolCode.SessionRequired, "sign in at the destination");
        var services = new ServiceManager(device.Router);
        services.GetRequestResolver(signIn, new RequestResolverDependencies<string, string> { Serializer = Text })((_, response) =>
        {
            return response.Fail(refusal);
        });

        Deliver(First, To(7, Presenting(RequestOf(1, signIn), Token)));
        await Settle();

        var answer = Assert.Single(_transport.Sent);
        Assert.Equal(1u, answer.Envelope.Header.CallId);
        Assert.Equal(refusal with { Relays = 1 }, answer.Envelope.Failure);
    }


    [Fact]
    public async Task Relays_a_request_to_the_destination_it_names_admitted_once_and_brings_the_answer_back_under_its_call_id_a_failure_of_the_target_s_one_relay_more()
    {
        var admissions = 0;

        using var device = StartRelayed(new Setup
        {
            Relay = new RelayOptions
            {
                BeforeRoute = new BeforeRequest((_) =>
                {
                    admissions += 1;

                    return true;
                }),
            },
        });

        // one at a time: the TypeScript side answers each within its delivery, over its pipe
        Deliver(First, To(7, RequestOf(1, payload: "hi")));
        await Settle();
        Deliver(First, To(7, RequestOf(3, Failing)));
        await Settle();
        Deliver(First, To(7, RequestOf(5, Echo with { ProcedureId = 9 })));
        await Settle();

        var answers = _transport.Sent.Select((entry) =>
        {
            return entry.Envelope.Failure ?? (object)entry.Envelope.Header;
        }).ToList();

        Assert.Equal(["first result 1 HI", "first failure 3 21", "first failure 5 ProcedureUnknown"], SentSince());
        Assert.Equal<object>(
            [
                // an answer names its call alone
                new ResultHeader { CallId = 1 },
                Failure.OfApplication(21, "nothing to echo") with { Relays = 1 },
                Failure.OfProtocol(ProtocolCode.ProcedureUnknown, "no procedure 9 in service 2") with { Relays = 1 },
            ],
            answers);
        Assert.Equal(3, admissions);

        // the target's own failures are answered, not reported
        Assert.Empty(_errors);
        Assert.Equal([new Destination(7, "the device")], Router.Destinations());
    }

    [Fact]
    public async Task A_relay_returns_the_first_refusal_of_a_destinations_ordered_admission_with_its_detail()
    {
        await using var transport = new MemoryTransportServer(new MemoryTransportServerOptions { Clock = _time });
        await using var device = new Server<string>(transport, new ServerOptions { Scheduler = _scheduler, ResolverScheduler = _scheduler });
        await using var outbound = new MemoryTransportClient();
        using var toDevice = new RouterClient(outbound, new RouterClientOptions { Scheduler = _scheduler, ResolverScheduler = _scheduler });
        var procedure = SeveralProcedures.Publish;
        var admitWriter = false;
        var service = new ServiceServer<SeveralProcedures>([procedure], new ServiceServerOptions<SeveralProcedures>
        {
            Admissions = new SeveralAdmissions(new Dictionary<string, AdmissionHook>
            {
                ["writer"] = new AdmissionHook
                {
                    Admits = (_) => { return admitWriter; },
                    Detail = "writers alone",
                },
            }),
        });
        service.On(procedure, (_, _) => { throw new InvalidOperationException("a refused call reached its resolver"); });
        service.Offer(device);
        await transport.Start();
        await outbound.Connect(new MemoryTransportClientConnectOptions { Server = transport });
        Start(new RouterServerOptions { Relay = Admitting });
        _transport.Open(First);
        Router.RegisterDestination(toDevice, new DestinationOptions { DestinationId = 7, Label = "the device" });

        var firstReply = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var secondReply = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _transport.OnSend = (_, envelope) =>
        {
            if (envelope.Header is FailureHeader { CallId: 1 })
            {
                firstReply.TrySetResult();
            }
            if (envelope.Header is FailureHeader { CallId: 3 })
            {
                secondReply.TrySetResult();
            }
        };

        Deliver(First, To(7, RequestOf(1, procedure.Procedure)));
        await firstReply.Task.WaitAsync(Patience, Cancelled);
        admitWriter = true;
        Deliver(First, To(7, RequestOf(3, procedure.Procedure)));
        await secondReply.Task.WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(
            [
                Failure.OfProtocol(ProtocolCode.AccessDenied, "writers alone") with { Relays = 1 },
                Failure.OfProtocol(ProtocolCode.SessionRequired, "the call runs in no session") with { Relays = 1 },
            ],
            _transport.Sent.Select((entry) => { return entry.Envelope.Failure; }));
        Assert.Equal(["first failure 1 AccessDenied", "first failure 3 SessionRequired"], SentSince());
    }

    [Fact]
    public async Task Refuses_before_leg_B_the_routing_not_admitted_the_destination_unknown_a_subscription_a_payload_past_the_target_s_limit_and_sends_the_target_nothing()
    {
        using var device = StartRelayed(new Setup
        {
            DeviceLimits = new RouterLimits { MaximumPayloadBytes = 4 },
            Relay = new RelayOptions
            {
                BeforeRoute = new BeforeRequest((request) =>
                {
                    return request.Header.CallId != 1;
                }),
            },
        });

        Deliver(First, To(7, RequestOf(1)));
        Deliver(First, To(8, RequestOf(3)));
        Deliver(First, To(7, SubscribingOf(5, procedure: Echo)));
        Deliver(First, To(7, RequestOf(7, payload: "too long")));
        await Settle();

        Assert.Equal(
            [
                "first failure 1 AccessDenied",
                "first failure 3 DestinationUnknown",
                "first failure 5 SubscriptionUnsupported",
                "first failure 7 PayloadTooLarge",
            ],
            SentSince());
        Assert.Empty(device.Pipe.ClientSent);
    }

    [Fact]
    public async Task Hands_beforeRoute_a_JWT_unresolved_refusing_a_scheme_to_come_CREDENTIAL_UNSUPPORTED_and_an_ELSEWHERE_that_carried_nothing_SESSION_REQUIRED_before_it_OPAQUE_resolves_to_leg_A_s_connection_s_session_which_beforeRoute_reads()
    {
        var token = SessionToken.Parse("AAECAwQFBgcICQoLDA0ODw");
        var admitted = new List<(uint CallId, object? Data)>();

        using var device = StartRelayed(new Setup
        {
            SessionOf = (request, _) =>
            {
                return ValueTask.FromResult(CallSession.ConnectionSessionOf(request.Header.Credential, (token, "ada")));
            },
            Relay = new RelayOptions
            {
                BeforeRoute = new BeforeRequest((request) =>
                {
                    admitted.Add((request.Header.CallId, request.Session?.Data));

                    return true;
                }),
            },
        });

        // a JWT read from its scheme alone reaches beforeRoute in no session, and its destination,
        // registered with no audience, cannot take it; one at a time, as each settles in its turn
        Deliver(First, To(7, Presenting(RequestOf(1), Credential.Jwt("a.b.c"))));
        await Settle();
        Deliver(First, To(7, Presenting(RequestOf(3), Credential.Elsewhere())));
        await Settle();
        Deliver(First, To(8, Presenting(RequestOf(5), Credential.Of((CredentialScheme)7, []))));
        await Settle();

        Assert.Equal(
            [
                "destination 7 is unreachable: it verifies another audience than the one the token names, or none",
                "no credential came",
                "OPAQUE, JWT, ELSEWHERE",
            ],
            _transport.Sent.Select((entry) =>
            {
                return entry.Envelope.Failure!.Detail;
            }));
        Assert.Equal(
            ["first failure 1 DestinationUnreachable", "first failure 3 SessionRequired", "first failure 5 CredentialUnsupported"],
            SentSince());
        Assert.Equal([(1u, (object?)null)], admitted);
        Assert.Empty(device.Pipe.ClientSent);
        admitted.Clear();

        // none and its OPAQUE run in leg A's connection's session; another token does not hold.
        // One at a time: the TypeScript side answers each within its delivery, over its pipe
        Deliver(First, To(7, RequestOf(7, payload: "hi")));
        await Settle();
        Deliver(First, To(7, Presenting(RequestOf(9, payload: "ho"), token)));
        await Settle();
        Deliver(First, To(7, Presenting(RequestOf(11), SessionToken.Parse("AQIDBAUGBwgJCgsMDQ4PEA"))));
        await Settle();

        Assert.Equal("the credential does not hold", _transport.Sent[^1].Envelope.Failure!.Detail);
        Assert.Equal(["first result 7 HI", "first result 9 HO", "first failure 11 SessionRequired"], SentSince());
        Assert.Equal([(7u, (object?)"ada"), (9u, "ada")], admitted);

        // leg B presents nothing, for each of the two it carried
        Assert.Equal(
            [new RequestHeader { CallId = 1, ServiceId = 2, ProcedureId = 1 }, new RequestHeader { CallId = 3, ServiceId = 2, ProcedureId = 1 }],
            device.Pipe.ClientSent.Select((bytes) =>
            {
                return (RequestHeader)EnvelopeCodec.ReadEnvelope(bytes, new EnvelopeReadOptions { Side = RouterSide.Server, MaximumEnvelopeBytes = int.MaxValue })!.Header;
            }));
    }

    [Fact]
    public async Task Answers_a_JWT_and_an_ELSEWHERE_it_forwards_without_verifying_ACCESS_DENIED_once_beforeRoute_is_requireSession_a_call_in_none_SESSION_REQUIRED_and_relays_an_OPAQUE_that_holds()
    {
        using var device = StartRelayed(new Setup
        {
            SessionOf = (request, _) =>
            {
                return ValueTask.FromResult(request.Header.Credential is null ? null : CallSession.ConnectionSessionOf(request.Header.Credential, (Token, "leg A")));
            },
            Relay = new RelayOptions { BeforeRoute = RequiringSession },
        });

        Deliver(First, To(7, Presenting(RequestOf(1), Credential.Jwt("a.b.c"))));
        _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(To(7, Presenting(RequestOf(3), Credential.Elsewhere()))), "Bearer mF_9.B5f-4.1JqM"));
        Deliver(First, To(7, RequestOf(5)));
        Deliver(First, To(7, Presenting(RequestOf(7, payload: "hi"), Token)));
        await Settle();

        Assert.Equal(
            ["1 AccessDenied 0", "3 AccessDenied 0", "5 SessionRequired 0", "7 result"],
            _transport.Sent
                .Select((entry) =>
                {
                    return entry.Envelope.Failure is { } failure
                        ? $"{entry.Envelope.Header.CallId} {CodeOf(failure)} {failure.Relays}"
                        : $"{entry.Envelope.Header.CallId} result";
                })
                .Order(StringComparer.Ordinal));

        // leg B carried the OPAQUE call alone
        Assert.Single(device.Pipe.ClientSent);
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Keeps_the_default_JWT_a_client_presents_through_a_relay_whose_beforeRoute_is_requireSession_its_ACCESS_DENIED_withdraws_nothing()
    {
        var credential = Credential.Jwt("a.b.c");
        var legA = new Pipe(First, null) { Clock = _time, IsSecure = true };
        var withdrawn = new List<CredentialScheme>();

        using var device = DeviceOf(new Setup());
        using var router = new RouterServer(
            legA.Server,
            new RouterServerOptions { Relay = new RelayOptions { BeforeRoute = RequiringSession }, ResolverScheduler = _scheduler, Scheduler = _scheduler });
        using var requester = new RouterClient(legA.Client, new RouterClientOptions { Credential = credential, ResolverScheduler = _scheduler, Scheduler = _scheduler });

        router.RegisterDestination(device.ToDevice, new DestinationOptions { DestinationId = 7 });
        requester.CredentialWithdrawn += (scheme) =>
        {
            withdrawn.Add(scheme);
        };
        legA.Open();

        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return requester.Request(
                BytesOf("hi"),
                new RouterRequest(Echo, new ResolvedRequestOptions { DestinationId = 7, Timeout = TimeSpan.FromSeconds(5) })).WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(((ushort)ProtocolCode.AccessDenied, (byte)0), (refused.Code, refused.Relays));
        Assert.Empty(withdrawn);
        Assert.Equal(credential, requester.Credential);
        Assert.Empty(device.Pipe.ClientSent);
    }

    // spec 14.7
    [Fact]
    public async Task Lends_its_connections_session_to_a_call_it_forwards_after_a_call_of_its_own_alone()
    {
        var asks = 0;
        await using var transport = new MemoryTransportServer(new MemoryTransportServerOptions { Clock = _time });
        await using var destination = new Server<string>(transport, new ServerOptions
        {
            Credentials = new Credentials
            {
                Audiences = ["api"],
                VerifyAccessToken = (request, _) =>
                {
                    var token = request.Token;
                    Assert.Equal("relay", token);

                    return ValueTask.FromResult<JsonElement?>(JsonSerializer.SerializeToElement(new
                    {
                        aud = "api",
                        exp = _time.GetUtcNow().ToUnixTimeSeconds() + 600,
                        iss = Issuer,
                        sub = token,
                    }));
                },
            },
        });
        destination.Services.GetRequestResolver(Echo, new RequestResolverDependencies<string, string> { Serializer = Text })((request, response) =>
        {
            var person = request.Session?.Data is JsonElement claims ? claims.GetProperty("sub").GetString() : null;

            return response.Answer(person ?? "nobody");
        });
        await transport.Start();
        await using var outbound = new MemoryTransportClient(new MemoryTransportClientOptions { Clock = _time });
        using var legB = new RouterClient(outbound, new RouterClientOptions
        {
            AccessToken = (_) =>
            {
                Interlocked.Increment(ref asks);

                return ValueTask.FromResult<string?>("relay");
            },
        });
        await outbound.Connect(new MemoryTransportClientConnectOptions { Server = transport });
        var legA = new Pipe(First, null) { Clock = _time, IsSecure = true };
        using var relaying = new RouterServer(legA.Server, new RouterServerOptions
        {
            Relay = new RelayOptions { BeforeRoute = destination.ShareLegBSession },
            SessionOf = (request, _) =>
            {
                return ValueTask.FromResult(CallSession.ConnectionSessionOf(request.Header.Credential, (Token, "requester")));
            },
        });
        using var requester = new RouterClient(legA.Client, new RouterClientOptions());
        relaying.RegisterDestination(legB, new DestinationOptions { DestinationId = 7 });
        legA.Open();

        Assert.Equal("nobody", await Forwarded());
        Assert.Equal(0, asks);
        var own = await legB.Request(ReadOnlyMemory<byte>.Empty, new RouterRequest(Echo, new ResolvedRequestOptions { Timeout = Patience }))
            .WaitAsync(Patience, Cancelled);
        Assert.Equal("relay", Text.Decode(own.Payload));
        Assert.Equal("relay", await Forwarded());
        await destination.Router.EndSession(new SessionIdentifier { Issuer = Issuer, Sub = "relay" });
        Assert.Equal("nobody", await Forwarded());
        await outbound.Reconnect();
        Assert.Equal("nobody", await Forwarded());
        _time.Advance(TimeSpan.FromSeconds(14));
        Assert.Equal(1, asks);

        async Task<string> Forwarded()
        {
            var answer = await requester.Request(ReadOnlyMemory<byte>.Empty, new RouterRequest(Echo, new ResolvedRequestOptions
            {
                DestinationId = 7,
                Timeout = Patience,
            })).WaitAsync(Patience, Cancelled);

            return Text.Decode(answer.Payload);
        }
    }

    [Fact]
    public async Task Answers_a_JWT_past_the_calls_its_key_set_lets_wait_CAPACITY_EXCEEDED_at_its_first_step_reporting_nothing_as_a_relay_that_verifies()
    {
        var answers = new List<TaskCompletionSource<IReadOnlyList<JwtSetKey>>>();

        // leg B secure, so a bearer token crosses it
        using var device = DeviceOf(new Setup { IsSecure = true });

        Start(new RouterServerOptions
        {
            Credentials = new Credentials
            {
                Audiences = [Audience],
                KeySet = new JwtKeySet
                {
                    Issuers = [Issuer],
                    Ask = (_, _) =>
                    {
                        var answer = new TaskCompletionSource<IReadOnlyList<JwtSetKey>>();

                        answers.Add(answer);

                        return new ValueTask<IReadOnlyList<JwtSetKey>>(answer.Task);
                    },
                    MaximumWaitingCalls = 1,
                },
            },
            Relay = Admitting with { Verifies = true },
        });
        _transport.Open(First);
        Router.RegisterDestination(device.ToDevice, new DestinationOptions { DestinationId = 7, Audience = Audience });

        var token = Credential.Jwt(JwtOf(_time.GetUtcNow().ToUnixTimeSeconds() + 3_600));

        // the ask its one call left answers no key: within the minute, a token waits for the deadline
        Deliver(First, To(7, Presenting(RequestOf(1, payload: "hi"), token)));
        await Settle();
        Deliver(First, CancelOf(1));
        await Settle();
        answers[0].SetResult([]);
        await Settle();

        // one waits for the deadline; the other would wait past the one the relay lets
        Deliver(First, To(7, Presenting(RequestOf(3, payload: "ho"), token)));
        Deliver(First, To(7, Presenting(RequestOf(5, payload: "hu"), token)));
        await Settle();

        Assert.Equal(["first failure 5 CapacityExceeded"], SentSince());
        Assert.Single(answers);
        Assert.Empty(device.Pipe.ClientSent);

        // at the deadline, the ask then names its kid: verified, the other goes on through leg B,
        // whatever the device answers it
        _time.Advance(TimeSpan.FromMinutes(1));
        await Settle();
        Assert.Equal(2, answers.Count);
        answers[1].SetResult([new JwtSetKey { Algorithm = JwtAlgorithm.Hs256, Jwk = Jwk }]);
        await Settle();

        Assert.Single(device.Pipe.ClientSent);
        Assert.Single(SentSince());
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Cancels_leg_B_when_leg_A_cancels_its_call_when_its_connection_goes_and_when_the_relay_is_disposed_freeing_the_call_id_each_time()
    {
        using var device = StartRelayed();

        Deliver(First, To(7, RequestOf(1, Held)));
        await Settle();
        Deliver(First, CancelOf(1));
        await Settle();

        Assert.Equal(1, device.Aborted);

        // the same call id, free again, relayed anew
        Deliver(First, To(7, RequestOf(1, Held)));
        await Settle();
        _transport.Closed(First);
        await Settle();

        Assert.Equal(2, device.Aborted);

        _transport.Open(First);
        Deliver(First, To(7, RequestOf(1, Held)));
        await Settle();
        Router.Dispose();
        await Settle();

        // a signal carries no reason here: the device took a cancel for each
        Assert.Equal(3, device.Aborted);
        Assert.Equal(
            [EnvelopeKind.Request, EnvelopeKind.Cancel, EnvelopeKind.Request, EnvelopeKind.Cancel, EnvelopeKind.Request, EnvelopeKind.Cancel],
            KindsOf(device.Pipe.ClientSent));

        // leg A heard nothing: each answer went nowhere
        Assert.Empty(_transport.Sent);
    }

    [Fact]
    public async Task Cancels_leg_B_when_leg_A_cancels_its_call_as_leg_B_s_request_is_handed_over()
    {
        var taken = new List<EnvelopeKind>();

        using var device = StartRelayed();

        // leg A's cancel comes as the device takes the request
        device.Router.Debug += (direction, envelope) =>
        {
            if (direction != DebugDirection.Rx)
            {
                return;
            }

            taken.Add(envelope.Header.Kind);

            if (taken.Count == 1)
            {
                Deliver(First, CancelOf(1));
            }
        };
        Deliver(First, To(7, RequestOf(1, Held)));
        await Settle();

        Assert.Equal([EnvelopeKind.Request, EnvelopeKind.Cancel], taken);
        Assert.Equal(1, device.Aborted);
        Assert.Empty(_transport.Sent);
    }

    [Fact]
    public async Task Relays_over_a_pipe_that_hands_each_message_a_turn_later_and_cancels_over_it()
    {
        using var device = StartRelayed(new Setup { IsDeferred = true });

        Deliver(First, To(7, RequestOf(1, payload: "hi")));
        Deliver(First, To(7, RequestOf(3, Held)));
        await Settle();

        Assert.Equal(["first result 1 HI"], SentSince());

        Deliver(First, CancelOf(3));
        await Settle();

        Assert.Equal(1, device.Aborted);
        Assert.Empty(SentSince());
    }

    [Fact]
    public async Task Answers_unreachable_when_the_target_never_had_the_request_and_lost_when_it_went_after_it_had_it_reporting_why()
    {
        using var device = StartRelayed();

        Deliver(First, To(7, RequestOf(1, Held)));
        await Settle();
        device.Pipe.Close();
        await Settle();
        Deliver(First, To(7, RequestOf(3)));
        await Settle();

        var failures = _transport.Sent.Select((entry) =>
        {
            return entry.Envelope.Failure;
        }).ToList();

        Assert.Equal(["first failure 1 DestinationLost", "first failure 3 DestinationUnreachable"], SentSince());

        // the relay's own, with no address behind it: why is reported, with leg A's connection
        Assert.Equal(
            [
                Failure.OfProtocol(ProtocolCode.DestinationLost, "destination 7 was lost once handed the request: the procedure may have run"),
                Failure.OfProtocol(ProtocolCode.DestinationUnreachable, "destination 7 is unreachable: nothing was tried"),
            ],
            failures);
        Assert.Equal(["the connection closed before the answer first", $"{DeviceHandle} is not open first"], Reported());
    }

    // spec 14.5
    [Fact]
    public async Task Hands_leg_A_s_transport_the_relayed_result_once_answers_nothing_after_it_refuses_it_and_reports_why_with_leg_A_s_connection()
    {
        using var device = StartRelayed();

        _transport.SendErrors[First] = new IOException("the socket is closed");
        Deliver(First, To(7, RequestOf(1, payload: "hi")));
        await Settle();
        _transport.SendErrors.Clear();

        // its call was answered once the transport had the result: a second answer goes nowhere
        Assert.Equal(["first result 1 HI"], SentSince());
        Assert.Equal(["the socket is closed first"], Reported());
    }

    // spec 14.5
    [Fact]
    public async Task Answers_a_relayed_result_past_leg_A_s_limit_PROCEDURE_FAILED_with_no_detail_and_reports_PAYLOAD_TOO_LARGE_with_leg_A_s_connection()
    {
        // 8 bytes of prefix, 20 of an announcement and 36 of payload fill leg A's chunk of 64; one more
        // would need a transfer, which this relay sends none of
        using var device = StartRelayed(new Setup { Limits = new RouterLimits { ChunkBytes = 64, WindowBytes = 128, MaximumTransfers = 0 } });

        Deliver(First, To(7, RequestOf(1, payload: new string('x', 36))));
        await Settle();
        Deliver(First, To(7, RequestOf(3, payload: new string('y', 37))));
        await Settle();

        Assert.Equal(Failure.OfProtocol(ProtocolCode.ProcedureFailed), _transport.Sent[^1].Envelope.Failure);
        Assert.Equal([$"first result 1 {new string('X', 36)}", "first failure 3 ProcedureFailed"], SentSince());
        Assert.Equal(["PayloadTooLarge first"], Reported());
    }

    [Fact]
    public async Task Ends_leg_B_past_the_relay_s_timeout_cancelling_it_at_the_target_and_answers_lost_no_timer_without_one()
    {
        var time = new RecordingTime(_time);

        using var device = StartRelayed(new Setup { Relay = Admitting with { Timeout = TimeSpan.FromMilliseconds(250) }, Clock = time });

        Deliver(First, To(7, RequestOf(1, Held)));
        await Settle();

        Assert.Equal([TimeSpan.FromMilliseconds(250)], time.Armed);

        _time.Advance(TimeSpan.FromMilliseconds(250));
        await Settle();

        // its call id on leg B stays reserved as long as its timeout, against a late answer
        Assert.Equal([TimeSpan.FromMilliseconds(250), TimeSpan.FromMilliseconds(250)], time.Armed);
        Assert.Equal(1, device.Aborted);
        Assert.Equal(0, _transport.Sent[0].Envelope.Failure!.Relays);
        Assert.Equal(["first failure 1 DestinationLost"], SentSince());

        var (reason, connectionHandle) = Assert.Single(_errors);

        Assert.Contains("250", reason.Message, StringComparison.Ordinal);
        Assert.Equal(First, connectionHandle);

        // a relay of no timeout, on its own leg A, arms none
        var legA = new ScriptedTransport { Clock = time };

        using var unbounded = new RouterServer(
            legA,
            new RouterServerOptions { Relay = Admitting, ResolverScheduler = _scheduler, Scheduler = _scheduler });
        using var behind = DeviceOf(new Setup { Clock = time });

        legA.Open(First);
        unbounded.RegisterDestination(behind.ToDevice, new DestinationOptions { DestinationId = 7 });

        var armed = time.Armed.Count;

        legA.Deliver(First, EnvelopeCodec.WriteEnvelope(To(7, RequestOf(1, Held))));
        await Settle();

        Assert.Empty(time.Armed.Skip(armed));
    }

    // docs/support.md, Differences: leg A ended by its CANCEL or its close, the dispose made ahead of
    // that turn, sets leg B's token aside
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Leaves_leg_B_on_a_connection_of_its_own_uncancelled_as_leg_A_ends_right_ahead_of_its_router_s_dispose(bool isClosed)
    {
        using var gate = new ManualResetEventSlim();

        Start(new RouterServerOptions { Relay = Admitting });
        _transport.Open(First);
        _transport.Open(Second);
        Router.RegisterDestination(new ConnectionTarget(Second), new DestinationOptions { DestinationId = 7 });
        Deliver(First, To(7, RequestOf(1, payload: "hi")));
        await Settle();
        Assert.Equal(["second request 2 hi"], SentSince());
        _scheduler.Post(() =>
        {
            gate.Wait(Patience, Cancelled);
        });

        if (isClosed)
        {
            _transport.Closed(First);
        }
        else
        {
            Deliver(First, CancelOf(1));
        }

        Router.Dispose();
        gate.Set();
        await Settle();
        _time.Advance(TimeSpan.FromSeconds(5));
        await Settle();
        Assert.Empty(SentSince());
    }

    [Fact]
    public async Task Holds_a_transfer_to_the_target_s_limit_at_its_opening_and_relays_one_to_the_destination_it_opened_on()
    {
        var limits = new RouterLimits { ChunkBytes = 1_024, MaximumEnvelopeBytes = 1_024, WindowBytes = 4_096 };
        var legA = new Pipe(First, null) { Clock = _time };
        var admissions = 0;
        var credits = new List<uint>();

        using var router = new RouterServer(
            legA.Server,
            new RouterServerOptions
            {
                Limits = limits,
                Relay = new RelayOptions
                {
                    BeforeRoute = new BeforeRequest((_) =>
                    {
                        admissions += 1;

                        return true;
                    }),
                },
                ResolverScheduler = _scheduler,
                Scheduler = _scheduler,
            });
        using var requester = new RouterClient(
            legA.Client,
            new RouterClientOptions { Limits = limits, ResolverScheduler = _scheduler, Scheduler = _scheduler });
        using var behind = DeviceOf(new Setup { DeviceLimits = limits with { MaximumPayloadBytes = 4_096 } });

        var registration = router.RegisterDestination(behind.ToDevice, new DestinationOptions { DestinationId = 7 });

        // registered in its place as the transfer comes, and never asked
        var later = new RefusingTarget(behind.ToDevice.Limits);

        router.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Tx && envelope.Header is CreditHeader credit)
            {
                credits.Add(credit.CallId);
            }

            if (direction == DebugDirection.Rx && envelope.Header is ChunkHeader && registration.Unregister())
            {
                router.RegisterDestination(later, new DestinationOptions { DestinationId = 7 });
            }
        };
        legA.Open();

        Task<RouterResult> Ask(int length)
        {
            return requester.Request(
                BytesOf(new string('x', length)),
                new RouterRequest(Echo, new ResolvedRequestOptions { DestinationId = 7, Timeout = TimeSpan.FromSeconds(5) })).WaitAsync(Patience, Cancelled);
        }

        // past the device's 4 KiB: refused at its opening, before any credit
        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return Ask(5_000);
        });

        Assert.Equal((ushort)ProtocolCode.PayloadTooLarge, refused.Code);
        Assert.Equal(0, refused.Relays);
        Assert.Empty(credits);
        Assert.Empty(behind.Pipe.ClientSent);

        // within it: credited, and relayed to the device it opened on
        Assert.Equal(new string('X', 3_000), TextOf((await Ask(3_000)).Payload));
        Assert.NotEmpty(credits);
        Assert.Equal(2, admissions);
    }

    [Fact]
    public async Task Asks_a_connection_of_its_own_by_a_command_cancels_it_with_leg_A_answers_lost_when_it_goes_and_unreachable_after_until_a_connection_opened_since_takes_its_place()
    {
        // the connection the device opened next, under a handle its transport never gave
        const string Newcomer = "type=WS;ip=127.0.0.1;port=50002;ordinal=2";

        Start(new RouterServerOptions { Relay = Admitting });
        _transport.Open(First);
        _transport.Open(Second);

        var registration = Router.RegisterDestination(new ConnectionTarget(Second), new DestinationOptions { DestinationId = 9 });

        Deliver(First, To(9, RequestOf(1, payload: "hi")));
        await Settle();
        Deliver(Second, ResultOf(2, "HI"));
        await Settle();

        // leg A's cancel goes on to the connection
        Deliver(First, To(9, RequestOf(3)));
        await Settle();
        Deliver(First, CancelOf(3));
        await Settle();
        Deliver(First, To(9, RequestOf(5)));
        await Settle();
        _transport.Closed(Second);
        await Settle();

        // the connection opened next is not the destination
        _transport.Open(Newcomer);
        Deliver(First, To(9, RequestOf(7)));
        await Settle();

        // the command names no destination: the connection is what is behind the relay
        Assert.Equal(new RequestHeader { CallId = 2, ServiceId = 2, ProcedureId = 1 }, _transport.Sent[0].Envelope.Header);
        Assert.Equal(
            [
                "second request 2 hi",
                "first result 1 HI",
                "second request 4 ",
                "second cancel 4",
                "second request 6 ",
                "first failure 5 DestinationLost",
                "first failure 7 DestinationUnreachable",
            ],
            SentSince());
        Assert.Equal([new Destination(9, null) { IsClosed = true }], Router.Destinations());
        Assert.True(registration.Destination.IsClosed);

        // registered on the connection it no longer holds, it is closed at once
        var again = Router.RegisterDestination(new ConnectionTarget(Second), new DestinationOptions { Replaces = registration });

        Deliver(First, To(9, RequestOf(9)));
        await Settle();

        Assert.True(again.Destination.IsClosed);
        Assert.Equal(["first failure 9 DestinationUnreachable"], SentSince());

        // in its place, the newcomer is asked; the relay disposed, neither leg hears more
        Router.RegisterDestination(new ConnectionTarget(Newcomer), new DestinationOptions { Replaces = again });
        Deliver(First, To(9, RequestOf(11, payload: "again")));
        await Settle();
        Router.Dispose();
        await Settle();

        Assert.False(registration.Unregister());
        Assert.Equal([$"{Newcomer} request 8 again"], SentSince());
        Assert.Equal(["the connection closed before the answer first"], Reported());
    }

    // RelayTests tests the relay alone; here, through the router, which hands it its own limits and
    // what its transport says each connection carries
    [Fact]
    public async Task Holds_a_connection_of_its_own_to_the_router_s_own_limits_and_passes_nothing_on_to_one_that_carries_no_request()
    {
        // past the default, so a limit not the router's own shows
        var past = LimitDefaults.MaximumPayloadBytes + 1;

        Start(new RouterServerOptions { Limits = RouterLimits.Default with { MaximumPayloadBytes = 2 * past }, Relay = Admitting });
        _transport.Open(First);
        _transport.Open(Second);
        _transport.Open(Third);
        _transport.OneWay.Add(Third);
        Router.RegisterDestination(new ConnectionTarget(Second), new DestinationOptions { DestinationId = 9 });
        Router.RegisterDestination(new ConnectionTarget(Third), new DestinationOptions { DestinationId = 11 });

        // a transfer's opening past the default, as full as its sender places it, credited; nothing
        // goes on before it is whole
        var opening = new RequestHeader { CallId = 1, ServiceId = 2, ProcedureId = 1, DestinationId = 9, Total = past };

        Deliver(First, new Envelope { Header = opening, Payload = new byte[new RouterCore.PayloadPlacement(RouterLimits.Default).OpeningBytesOf(opening)] });

        Deliver(First, To(11, RequestOf(3)));
        await Settle();

        Assert.Equal(
            Failure.OfProtocol(ProtocolCode.DestinationUnreachable, "destination 11 is unreachable: its connection carries no request"),
            _transport.Sent[^1].Envelope.Failure);
        Assert.Equal(["first credit 1", "first failure 3 DestinationUnreachable"], SentSince());
    }

    // how a relay test sets its routers up: the relay's options, the device's limits, whether the
    // device's pipe hands each message a turn later, and the clock they all keep
    private sealed record Setup
    {
        public RelayOptions Relay { get; init; } = Admitting;

        // the relay's own, leg A's: the default when none
        public RouterLimits? Limits { get; init; }

        public RouterLimits? DeviceLimits { get; init; }

        public bool IsDeferred { get; init; }

        // whether leg B is secure, which a bearer credential needs to cross it
        public bool IsSecure { get; init; }

        public TimeProvider? Clock { get; init; }

        public Func<SessionRequest, CancellationToken, ValueTask<CallSession?>>? SessionOf { get; init; }

        public IReadOnlyCollection<CredentialScheme>? CredentialSchemes { get; init; }
    }

    // a device behind the relay, its router and leg B to it; how many calls to held it saw cancelled
    private sealed class Device(Pipe pipe, (RouterServer Router, RouterClient ToDevice) routers) : IDisposable
    {
        public Pipe Pipe { get; } = pipe;

        public RouterServer Router { get; } = routers.Router;

        public RouterClient ToDevice { get; } = routers.ToDevice;

        public int Aborted { get; set; }

        public void Dispose()
        {
            ToDevice.Dispose();
            Router.Dispose();
        }
    }

    // a destination that refuses every call: it opened none
    private sealed class RefusingTarget(RouterLimits limits) : IRouterTarget
    {
        public RouterLimits Limits { get; } = limits;

        public Task<RouterResult> Request(ReadOnlyMemory<byte> payload, RouterRequest request)
        {
            return Task.FromException<RouterResult>(new InvalidOperationException("asked a call it did not open"));
        }
    }

    // the test's clock, which keeps how long each timer armed on it waits
    private sealed class RecordingTime(TimeProvider time) : TimeProvider
    {
        private readonly Lock _gate = new();
        private readonly List<TimeSpan> _armed = [];

        public List<TimeSpan> Armed
        {
            get
            {
                lock (_gate)
                {
                    return [.. _armed];
                }
            }
        }

        public override long TimestampFrequency
        {
            get
            {
                return time.TimestampFrequency;
            }
        }

        public override DateTimeOffset GetUtcNow()
        {
            return time.GetUtcNow();
        }

        public override long GetTimestamp()
        {
            return time.GetTimestamp();
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            lock (_gate)
            {
                _armed.Add(dueTime);
            }

            return time.CreateTimer(callback, state, dueTime, period);
        }
    }

    // a client's transport and a server's joined back to back, as one connection: what one end
    // sends, the other takes — within the send, or a turn later on the scheduler given, while the
    // connection is still open; a send while it is not open fails. Each end's bytes are kept, in order
    private sealed class Pipe
    {
        private readonly SerialScheduler? _deferring;
        private volatile bool _isOpen;

        public Pipe(string connectionHandle, SerialScheduler? deferring)
        {
            ConnectionHandle = connectionHandle;
            _deferring = deferring;
            Client = new PipeClient(this);
            Server = new PipeServer(this);
        }

        public string ConnectionHandle { get; }

        // what both its ends run on
        public TimeProvider Clock { get; init; } = TimeProvider.System;

        // whether its client end is secure, as a transport that never leaves the machine may say
        public bool IsSecure { get; init; }

        // whether its client end carries a credential beside an envelope
        public bool CarriesCredential { get; set; }

        // what each member its client's router asks of it throws, while set
        public Dictionary<string, Exception> AskErrors { get; } = [];

        public PipeClient Client { get; }

        public PipeServer Server { get; }

        public List<byte[]> ClientSent { get; } = [];

        public List<byte[]> ServerSent { get; } = [];

        public void Open()
        {
            _isOpen = true;
            Server.Opened();
        }

        public void Close()
        {
            _isOpen = false;
            Client.Closed();
            Server.Closed();
        }

        public Task FromClient(ReadOnlyMemory<byte> bytes)
        {
            if (!_isOpen)
            {
                return Task.FromException(new IOException($"{ConnectionHandle} is not open"));
            }

            var copy = bytes.ToArray();

            ClientSent.Add(copy);
            Hand(() =>
            {
                Server.Deliver(copy);
            });

            return Task.CompletedTask;
        }

        public Task FromServer(ReadOnlyMemory<byte> bytes, string connectionHandle)
        {
            if (!_isOpen || connectionHandle != ConnectionHandle)
            {
                return Task.FromException(new IOException($"{connectionHandle} is not open"));
            }

            var copy = bytes.ToArray();

            ServerSent.Add(copy);
            Hand(() =>
            {
                Client.Deliver(copy);
            });

            return Task.CompletedTask;
        }

        // within the send, or a turn later while the connection is still open
        private void Hand(Action deliver)
        {
            if (_deferring is null)
            {
                deliver();

                return;
            }

            _deferring.Post(() =>
            {
                if (_isOpen)
                {
                    deliver();
                }
            });
        }
    }

    // a pipe's client end
    private sealed class PipeClient(Pipe pipe) : IRouterClientTransport
    {
        // its router paused and resumed it, which hands what it hands all the same: no test of
        // this one's reaches a bound
        public void Pause()
        {
        }

        public void Resume()
        {
        }

        public TimeProvider Clock
        {
            get
            {
                return pipe.Clock;
            }
        }

        public bool IsSecure
        {
            get
            {
                Asked(nameof(IsSecure));

                return pipe.IsSecure;
            }
        }

        public bool Carries(string credential)
        {
            Asked(nameof(Carries));

            return pipe.CarriesCredential;
        }

        private void Asked(string member)
        {
            if (pipe.AskErrors.TryGetValue(member, out var broken))
            {
                throw broken;
            }
        }

        public event Action<TransportMessage>? Message;

        public event Action<bool, bool>? Close;

        public void Deliver(byte[] bytes)
        {
            Message?.Invoke(new TransportMessage(bytes, false));
        }

        public void Closed()
        {
            Close?.Invoke(false, false);
        }

        public Task Send(TransportMessage message)
        {
            var bytes = message.Bytes;

            return pipe.FromClient(bytes);
        }
    }

    // a pipe's server end, of its one connection
    private sealed class PipeServer(Pipe pipe) : IRouterServerTransport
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
                return pipe.Clock;
            }
        }

        public event Action<string>? Connection;

        public event Action<TransportMessage, string>? Message;

        public event Action<bool, string>? Close;

        public void Opened()
        {
            Connection?.Invoke(pipe.ConnectionHandle);
        }

        public void Closed()
        {
            Close?.Invoke(false, pipe.ConnectionHandle);
        }

        public void Deliver(byte[] bytes)
        {
            Message?.Invoke(new TransportMessage(bytes, false), pipe.ConnectionHandle);
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            var bytes = message.Bytes;

            return pipe.FromServer(bytes, connectionHandle);
        }
    }
}
