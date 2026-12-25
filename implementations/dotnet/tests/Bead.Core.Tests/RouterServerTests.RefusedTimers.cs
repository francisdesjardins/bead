using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>
/// <see cref="RouterServer"/> on a clock that refuses a timer: what the timer was to bound ends, or
/// keeps the timer it had, and the refusal is reported with its connection (decision 0011).
/// </summary>
public sealed partial class RouterServerTests
{
    // constants

    private const string TimerRefusal = "the clock refuses this timer";

    private const int RefusedTotal = 5_000;

    private const string RefusalReported = TimerRefusal + " first";

    private static readonly TimeSpan BudgetWait = TimeSpan.FromSeconds(15);

    private static readonly TimeSpan Inactivity = TimeSpan.FromSeconds(30);

    // one transfer of RefusedTotal fills the budget
    private static readonly RouterLimits OneTransfer = new()
    {
        BufferedBytesBudget = RefusedTotal,
        ChunkBytes = 1_024,
        MaximumPayloadBytes = RefusedTotal,
    };

    // helpers

    // a router on a clock that refuses each timer the test says, an ELSEWHERE read as "id +end", its
    // end from the start and its data what was carried, its first connection open
    private PickyClock StartRefusing(RouterLimits? limits = null)
    {
        var clock = new PickyClock(_time);
        var started = _time.GetUtcNow().ToUnixTimeMilliseconds();

        Start(new RouterServerOptions
        {
            Clock = clock,
            Credentials = new Credentials
            {
                Audience = Audience,
                Keys = [new JwtKey { Algorithm = JwtAlgorithm.Hs256, Issuer = Issuer, Jwk = Jwk }],
                Verify = (carried, _) =>
                {
                    var end = long.Parse(carried.Split('+')[1], CultureInfo.InvariantCulture);

                    return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession { Id = carried.Split(' ')[0], Data = carried, End = started + end });
                },
            },
            Limits = limits,
        });
        _transport.Open(First);

        return clock;
    }

    // echo, which no call of a test reaches
    private void RegisterUnreached()
    {
        Router.RegisterResolver(new RawResolver(Echo, (_) =>
        {
            throw new UnreachableResolverException();
        }));
    }

    // the opening of a request's transfer of RefusedTotal bytes, presenting `credential` when given
    private static Envelope OpeningOf(uint callId, Credential? credential = null)
    {
        var header = (RequestHeader)RequestOf(callId).Header with { Credential = credential, Total = RefusedTotal };

        return new Envelope { Header = header, Payload = new byte[new RouterCore.PayloadPlacement(OneTransfer).OpeningBytesOf(header)] };
    }

    // the chunk behind that opening, more to come
    private static Envelope ChunkAfterOpeningOf(uint callId)
    {
        var placement = new RouterCore.PayloadPlacement(OneTransfer);

        return new Envelope
        {
            Header = new ChunkHeader { CallId = callId, IsLast = false, Offset = OpeningOf(callId).Payload.Length },
            Payload = new byte[placement.PayloadBytesPerChunk],
        };
    }

    // the router's gauges of `names`, as "name count"
    private async Task<List<string>> CountsOf(params string[] names)
    {
        var counts = (await Router.Gauges().WaitAsync(Patience, Cancelled)).Counts;

        return [.. names.Select((name) =>
        {
            return string.Create(CultureInfo.InvariantCulture, $"{name} {counts[name]}");
        })];
    }

    // the test's clock, refusing each timer the test says
    private sealed class PickyClock(FakeTimeProvider time) : TimeProvider
    {
        public Func<TimeSpan, bool> Refuses { get; set; } = (_) =>
        {
            return false;
        };

        public override long TimestampFrequency
        {
            get
            {
                return time.TimestampFrequency;
            }
        }

        public override long GetTimestamp()
        {
            return time.GetTimestamp();
        }

        public override DateTimeOffset GetUtcNow()
        {
            return time.GetUtcNow();
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            if (Refuses(dueTime))
            {
                throw new InvalidOperationException(TimerRefusal);
            }

            return time.CreateTimer(callback, state, dueTime, period);
        }
    }

    private sealed class UnreachableResolverException : Exception;

    // tests

    // spec 13.10; decision 0011: at each of the moments a session is first kept, as its resolver
    // subscribes, as its answer goes, and as that answer keeps it anew
    [Theory]
    [InlineData(true, false)]
    [InlineData(false, false)]
    [InlineData(true, true)]
    public async Task A_credential_s_session_no_timer_bounds_as_it_is_first_kept_ends_behind_the_answer_the_refusal_reported_with_its_connection(bool subscribes, bool isEnded)
    {
        var clock = StartRefusing();
        var bounded = TimeSpan.FromMilliseconds(61_000);

        NotifierOf(async (_, response) =>
        {
            if (subscribes)
            {
                await response.RegisterNotification();
            }

            await _released.Task;
            await response.Answer("ok");
        });
        clock.Refuses = (delay) =>
        {
            return !isEnded && delay == bounded;
        };
        SubscribeElsewhere(First, (1, "ada +61000"));
        await Settle();

        if (isEnded)
        {
            await Router.EndSession(new SessionIdentifier { Scheme = CredentialScheme.Elsewhere, Id = "ada" }).WaitAsync(Patience, Cancelled);
            clock.Refuses = (delay) =>
            {
                return delay == bounded;
            };
        }

        _released.SetResult();
        await Settle();

        Assert.Equal(["first result 1 ok", "first failure 1 SessionRequired"], SentSince());
        Assert.Equal(Enumerable.Repeat(RefusalReported, subscribes && !isEnded ? 2 : 1), Reported());
        Assert.Empty(await SubscribedTo(News));
        Assert.Equal(["credentialSessions 0", "notifiedSubscriptions 0"], await CountsOf("credentialSessions", "notifiedSubscriptions"));
    }

    // spec 13.10; decision 0011
    [Fact]
    public async Task A_credential_s_session_no_timer_bounds_as_a_cancel_hands_its_place_over_ends_the_cancelled_call_s_signal_aborted()
    {
        var clock = StartRefusing();
        var signals = new List<CancellationToken>();

        NotifierOf(async (request, response) =>
        {
            signals.Add(request.Signal);
            await response.RegisterNotification();

            if (signals.Count == 1)
            {
                await _released.Task;
            }

            await response.Answer("ok");
        });
        SubscribeElsewhere(First, (1, "ada +61000"));
        await Settle();
        SubscribeElsewhere(First, (3, "ada +61000"));
        await Settle();
        Assert.Equal(["first result 3 ok"], SentSince());

        clock.Refuses = (delay) =>
        {
            return delay == TimeSpan.FromMilliseconds(61_000);
        };
        Deliver(First, CancelOf(1));
        await Settle();

        Assert.True(signals[0].IsCancellationRequested);
        Assert.Equal(["first failure 3 SessionRequired"], SentSince());
        Assert.Equal([RefusalReported], Reported());
        Assert.Empty(await SubscribedTo(News));
        _released.SetResult();
        await Settle();
    }

    // spec 13.10: a JWT's data is that of the token whose end the session keeps
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_renewal_whose_timer_its_clock_refuses_is_answered_and_leaves_the_session_its_end_its_timer_and_a_JWT_s_data(bool isJwt)
    {
        _time.SetUtcNow(DateTimeOffset.FromUnixTimeSeconds(4_000_000_000));

        var clock = StartRefusing();
        var start = _time.GetUtcNow().ToUnixTimeMilliseconds();
        var read = new List<string>();

        // a token's end is its exp and the minute of leeway
        void Present(uint callId, (int Seconds, bool Opens) presented)
        {
            var (seconds, opens) = presented;
            var request = opens ? SubscribingOf(callId) : RequestOf(callId);

            if (isJwt)
            {
                Deliver(First, Presenting(request, Credential.Jwt(JwtOf((start / 1_000) + seconds - 60))));
            }
            else
            {
                _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(Presenting(request, Credential.Elsewhere())), string.Create(CultureInfo.InvariantCulture, $"ada +{seconds * 1_000}")));
            }
        }

        async Task Read()
        {
            await Router.Notify(BytesOf(Probe), new NotifyRequest
            {
                Procedure = News.Address,
                Filter = (subscriber) =>
                {
                    var session = subscriber.Session!;
                    var data = session.Data is JsonElement claims
                        ? ((claims.GetProperty("exp").GetInt64() * 1_000) + 60_000 - start).ToString(CultureInfo.InvariantCulture)
                        : session.Data;

                    read.Add(string.Create(CultureInfo.InvariantCulture, $"{data} {session.End - start}"));

                    return false;
                },
            }).WaitAsync(Patience, Cancelled);
        }

        NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });
        EchoOf((_, response) =>
        {
            return response.Answer("ok");
        });
        Present(1, (100, true));
        await Settle();
        clock.Refuses = (delay) =>
        {
            return delay == TimeSpan.FromSeconds(200);
        };
        Present(3, (200, false));
        await Settle();

        Assert.Equal(["first result 1 ok", "first result 3 ok"], SentSince());
        Assert.Equal([RefusalReported], Reported());
        await Read();
        Present(5, (150, false));
        await Settle();
        SentSince();
        await Read();
        Assert.Equal(
            isJwt ? ["100000 100000", "150000 150000"] : ["ada +200000 100000", "ada +150000 150000"],
            read);
        await AdvanceBy(149_999);
        Assert.Empty(SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 1 SessionRequired"], SentSince());
    }

    // decision 0011: the first step's timer runs on at a renewal refused, and ends the session
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_renewal_whose_timer_its_clock_refuses_ends_the_session_at_the_end_it_had_and_one_whose_next_step_it_refuses_ends_then(bool isStep)
    {
        var clock = StartRefusing();
        var armed = isStep ? int.MaxValue : 61_000L;

        NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });
        EchoOf((_, response) =>
        {
            return response.Answer("ok");
        });
        SubscribeElsewhere(First, (1, isStep ? "ada +2592000000" : "ada +61000"));
        await Settle();
        clock.Refuses = (_) =>
        {
            return true;
        };

        if (!isStep)
        {
            DeliverElsewhere(First, (3, "ada +121000"));
            await Settle();
        }

        await AdvanceBy(armed - 1);
        Assert.Equal(isStep ? ["first result 1 ok"] : ["first result 1 ok", "first result 3 ok"], SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 1 SessionRequired"], SentSince());
        Assert.Equal([RefusalReported], Reported());
        Assert.Empty(await SubscribedTo(News));
    }

    // spec 9.0: a failure of its own, so PROCEDURE_FAILED; decision 0011
    [Theory]
    [InlineData("opening")]
    [InlineData("opening under a credential")]
    [InlineData("waiting")]
    [InlineData("admitted")]
    public async Task A_request_s_transfer_whose_timer_its_clock_refuses_is_answered_PROCEDURE_FAILED_and_holds_nothing(string moment)
    {
        var clock = StartRefusing(OneTransfer);
        var isHeld = moment is "waiting" or "admitted";
        var refused = isHeld ? 3u : 1u;

        RegisterUnreached();

        if (isHeld)
        {
            Deliver(First, OpeningOf(1));
            await Settle();
            SentSince();
        }

        if (moment == "admitted")
        {
            Deliver(First, OpeningOf(3));
            await Settle();
        }

        // the wait for the budget is half the inactivity
        clock.Refuses = (delay) =>
        {
            return delay == (moment == "waiting" ? BudgetWait : Inactivity);
        };

        if (moment == "admitted")
        {
            Deliver(First, CancelOf(1));
        }
        else if (moment == "opening under a credential")
        {
            _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(OpeningOf(1, Credential.Elsewhere())), "ada +61000"));
        }
        else
        {
            Deliver(First, OpeningOf(refused));
        }

        await Settle();
        Assert.Equal([$"first failure {refused} ProcedureFailed"], SentSince());

        // the calls abandoned have the same timer, each refusal told
        Assert.Equal(Enumerable.Repeat(RefusalReported, moment == "admitted" ? 3 : 1), Reported());

        if (moment == "waiting")
        {
            clock.Refuses = (_) =>
            {
                return false;
            };
            Deliver(First, CancelOf(1));
        }

        await AdvanceBy(60_000);
        Assert.Equal(
            ["answeringCalls 0", "bufferedBytes 0", "receivingTransfers 0", "reservedBytes 0"],
            await CountsOf("answeringCalls", "bufferedBytes", "receivingTransfers", "reservedBytes"));
    }

    // spec 12.6; decision 0011
    [Fact]
    public async Task A_transfer_whose_timer_its_clock_refuses_as_a_chunk_comes_keeps_the_timer_it_had_the_refusal_reported()
    {
        var clock = StartRefusing(OneTransfer);

        RegisterUnreached();
        Deliver(First, OpeningOf(1));
        await AdvanceBy(0);
        await AdvanceBy(10_000);
        SentSince();
        clock.Refuses = (_) =>
        {
            return true;
        };
        Deliver(First, ChunkAfterOpeningOf(1));
        await Settle();
        Assert.Equal([RefusalReported], Reported());
        SentSince();
        clock.Refuses = (_) =>
        {
            return false;
        };
        await AdvanceBy(19_999);
        Assert.Empty(SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 1 TransferStalled"], SentSince());
    }

    // spec 10.3: the call id is never free before its later end; decision 0011
    [Fact]
    public async Task A_call_id_whose_reservation_s_timer_its_clock_refuses_stays_reserved_until_its_connection_closes_and_its_call_ends()
    {
        var clock = StartRefusing();
        var call = Router.Request(BytesOf("now"), CommandOf(First));

        await Settle();
        clock.Refuses = (_) =>
        {
            return true;
        };
        await AdvanceBy(1_000);

        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return call.WaitAsync(Patience, Cancelled);
        });
        Assert.Equal(["first request 2 now", "first cancel 2"], SentSince());
        Assert.Equal([RefusalReported], Reported());

        // past twice its five seconds by default
        await AdvanceBy(10_000);
        Deliver(First, ResultOf(2));
        await Settle();
        Assert.Equal(["reservedCallIds 1"], await CountsOf("reservedCallIds"));
        Assert.Single(_errors);
        _transport.Closed(First);
        await Settle();
        Assert.Equal(["reservedCallIds 0"], await CountsOf("reservedCallIds"));
    }

    // spec 12.9: what comes late on it is known for late; decision 0011
    [Fact]
    public async Task A_call_abandoned_whose_timer_its_clock_refuses_stays_abandoned_until_its_connection_closes_its_transfer_ended()
    {
        var clock = StartRefusing(OneTransfer);

        RegisterUnreached();
        Deliver(First, OpeningOf(1));
        await Settle();
        clock.Refuses = (_) =>
        {
            return true;
        };
        Deliver(First, CancelOf(1));
        await Settle();
        await AdvanceBy(60_000);
        Deliver(First, ChunkAfterOpeningOf(1));
        await Settle();

        Assert.Equal([RefusalReported], Reported());
        Assert.Equal(["abandonedCalls 1", "receivingTransfers 0", "reservedBytes 0"], await CountsOf("abandonedCalls", "receivingTransfers", "reservedBytes"));
        _transport.Closed(First);
        await Settle();
        Assert.Equal(["abandonedCalls 0"], await CountsOf("abandonedCalls"));
    }

    // spec 12.8; decision 0011
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_call_whose_timer_its_clock_refuses_as_its_result_comes_fails_with_the_clock_s_error_and_is_cancelled(bool isWaiting)
    {
        var clock = StartRefusing(OneTransfer);

        RegisterUnreached();

        if (isWaiting)
        {
            Deliver(First, OpeningOf(1));
            await Settle();
            SentSince();
        }

        var call = Router.Request(BytesOf("all"), CommandOf(First, Timeout.InfiniteTimeSpan));

        await Settle();
        clock.Refuses = (delay) =>
        {
            return delay == (isWaiting ? BudgetWait : Inactivity);
        };

        var header = new ResultHeader { CallId = 2, Total = RefusedTotal };

        Deliver(First, new Envelope { Header = header, Payload = new byte[new RouterCore.PayloadPlacement(OneTransfer).OpeningBytesOf(header)] });
        await Settle();

        Assert.Equal(
            TimerRefusal,
            (await Assert.ThrowsAsync<InvalidOperationException>(() =>
            {
                return call.WaitAsync(Patience, Cancelled);
            })).Message);
        Assert.Equal(["first request 2 all", "first cancel 2"], SentSince());

        // the call id is reserved for as long as a transfer's inactivity, whose timer is refused too
        Assert.Equal(isWaiting ? [] : [RefusalReported], Reported());
        Assert.Equal(["pendingCalls 0", isWaiting ? "receivingTransfers 1" : "receivingTransfers 0"], await CountsOf("pendingCalls", "receivingTransfers"));
    }

    // spec 9.0, 12.7; decision 0011
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_result_whose_timer_its_clock_refuses_is_answered_PROCEDURE_FAILED_in_its_place_the_refusal_reported_once(bool isCredited)
    {
        var clock = StartRefusing(OneTransfer);

        Router.RegisterResolver(new RawResolver(Echo, (props) =>
        {
            return Router.Respond(RouterAnswer.OfPayload(new byte[RefusedTotal]), new AnswerTarget(props.ConnectionHandle, props.Header));
        }));
        clock.Refuses = (_) =>
        {
            return !isCredited;
        };
        Deliver(First, RequestOf(1));
        await Settle();

        if (isCredited)
        {
            Assert.StartsWith("first result 1 ", Assert.Single(SentSince()), StringComparison.Ordinal);
            clock.Refuses = (_) =>
            {
                return true;
            };
            Deliver(First, new Envelope { Header = new CreditHeader { CallId = 1, CreditEnd = RefusedTotal } });
            await Settle();
        }

        Assert.Equal(["first failure 1 ProcedureFailed"], SentSince());
        Assert.Equal([RefusalReported], Reported());
        await AdvanceBy(60_000);
        Assert.Empty(SentSince());
        Assert.Equal(["answeringCalls 0", "sendingTransfers 0"], await CountsOf("answeringCalls", "sendingTransfers"));
    }

    // spec 9.0: what this side throws of its own, in a turn nothing waits on
    [Fact]
    public async Task What_a_transport_throws_once_a_credential_resolved_fails_its_call_and_is_reported()
    {
        StartRefusing();
        NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });
        _transport.TwoWayError = new InvalidOperationException("no way back");
        SubscribeElsewhere(First, (1, "ada +61000"));
        await Settle();

        Assert.Equal(["first failure 1 ProcedureFailed"], SentSince());
        Assert.Equal(["no way back first"], Reported());
    }
}
