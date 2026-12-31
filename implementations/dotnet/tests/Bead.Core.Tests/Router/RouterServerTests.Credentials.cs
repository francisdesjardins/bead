using System.Buffers.Text;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>
/// <see cref="RouterServer"/>'s credentials: an <c>ELSEWHERE</c> resolved by its verifier from what
/// its transport carried (spec 13.11), in a later turn, its cancel and its close told by its
/// signal; a <c>JWT</c> verified against the keys its key set answers (spec 13.9); what a command
/// presents, failed before it goes when its transport cannot carry it (spec 13.4); and what a side
/// that takes a <c>JWT</c> is built with: its audience, and limits that hold its header (spec
/// 12.2).
/// </summary>
public sealed partial class RouterServerTests
{
    // constants

    private const string Carried = "Interop sub=ada";

    private const string Issuer = "https://hs256.example";

    private const string Audience = "bead-interop";

    // the audience of the destination behind a relay, another than its own
    private const string Destination = "https://device.example";

    private const long Minute = 60_000;

    // the roles of a token that names one
    private static readonly string[] Admin = ["admin"];

    private static readonly SessionIdentifier Grace = new() { Issuer = Issuer, Sub = "grace" };

    // an HS256 key of 32 bytes, and its JWK, which names it by the kid "first"
    private static readonly byte[] Secret = [.. Enumerable.Repeat((byte)1, 32)];

    private static readonly JsonElement Jwk = JwkOf("first");

    // helpers

    // the JWK of the key, named by `kid`
    private static JsonElement JwkOf(string kid)
    {
        return JsonSerializer.SerializeToElement(
            new Dictionary<string, string> { ["k"] = Base64Url.EncodeToString(Secret), ["kid"] = kid, ["kty"] = "oct" });
    }

    // an HS256 access token of the issuer for ada, under the key "first" or another kid of it, its
    // exp `exp` seconds since the epoch
    private static string JwtOf(long exp, string kid = "first")
    {
        return SignedOf(new Dictionary<string, object> { ["aud"] = Audience, ["exp"] = exp, ["iss"] = Issuer, ["sub"] = "ada" }, kid);
    }

    // an HS256 access token of an issuer, the issuer when none is given, under the key "first",
    // named by its sid or its sub, its exp the start of 2100
    private static string JwtOf((string Claim, string Value) identity, string issuer = Issuer)
    {
        return SignedOf(new Dictionary<string, object> { ["aud"] = Audience, ["exp"] = 4_102_444_800, ["iss"] = issuer, [identity.Claim] = identity.Value });
    }

    // claims, signed under the key, its kid "first" or the one given
    private static string SignedOf(Dictionary<string, object> claimed, string kid = "first")
    {
        var part = (object value) =>
        {
            return Base64Url.EncodeToString(JsonSerializer.SerializeToUtf8Bytes(value));
        };
        var header = part(new Dictionary<string, string> { ["alg"] = "HS256", ["kid"] = kid, ["typ"] = "at+jwt" });
        var claims = part(claimed);
        var signature = HMACSHA256.HashData(Secret, Encoding.ASCII.GetBytes($"{header}.{claims}"));

        return $"{header}.{claims}.{Base64Url.EncodeToString(signature)}";
    }

    // a router whose JWTs verify against its key set alone, which answers the key "first" once
    // `answer` settles, counting its asks in `asks`, on the first connection: echo answers its
    // session's sub, counting the calls it ran in `ran`
    private void StartAsking((TaskCompletionSource<IReadOnlyList<JwtSetKey>> Answer, Counts Counts) asking)
    {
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
                        asking.Counts.Asks += 1;

                        return new ValueTask<IReadOnlyList<JwtSetKey>>(asking.Answer.Task);
                    },
                },
            },
        });
        _transport.Open(First);
        EchoOf((request, response) =>
        {
            asking.Counts.Ran += 1;

            return response.Answer(request.Session?.Identifier?.Sub ?? "none");
        });
    }

    // a token of the key "first" that holds for a minute from the test's wall clock
    private string Holding()
    {
        return JwtOf(_time.GetUtcNow().ToUnixTimeSeconds());
    }

    // a router whose ELSEWHERE verifier is `verify`, on the first connection, its echo answering in
    // the session its call resolved to, by the id it carries
    private void StartVerifying(Func<string, CancellationToken, ValueTask<ElsewhereSession?>> verify)
    {
        Start(new RouterServerOptions
        {
            Credentials = new Credentials
            {
                Verify = (request, signal) =>
                {
                    return verify(request.Carried, signal);
                },
            },
        });
        _transport.Open(First);
        EchoOf((request, response) =>
        {
            return response.Answer(request.Session?.Identifier?.Id ?? "none");
        });
    }

    // a request of echo on `callId` presenting ELSEWHERE, with what its transport carried
    private void DeliverElsewhere(string connectionHandle, (uint CallId, string Carried) request)
    {
        _transport.Carrying(connectionHandle, (EnvelopeCodec.WriteEnvelope(Presenting(RequestOf(request.CallId), Credential.Elsewhere())), request.Carried));
    }

    // a router whose ELSEWHERE verifier holds a value "id +n" as the session of that id, its end n
    // milliseconds past the wall clock as it verifies, on the first connection: news subscribes,
    // then answers — a request of `hold` once `_released`, one of `late` subscribing only then — and
    // echo answers its session's id and end
    private void StartKeeping(TimeProvider? clock = null)
    {
        Start(new RouterServerOptions
        {
            Clock = clock,
            Credentials = new Credentials
            {
                Verify = (request, _) =>
                {
                    var carried = request.Carried;
                    var (id, after) = (carried.Split(' ')[0], long.Parse(carried.Split('+')[1], System.Globalization.CultureInfo.InvariantCulture));

                    return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession { Id = id, End = _time.GetUtcNow().ToUnixTimeMilliseconds() + after });
                },
            },
        });
        _transport.Open(First);
        NotifierOf(async (request, response) =>
        {
            if (request.Payload == "late")
            {
                await _released.Task;
            }

            await response.RegisterNotification();

            if (request.Payload == "hold")
            {
                await _released.Task;
            }

            await response.Answer("ok");
        });
        EchoOf((request, response) =>
        {
            return response.Answer($"{request.Session?.Identifier?.Id} {request.Session?.End - _time.GetUtcNow().ToUnixTimeMilliseconds()}");
        });
    }

    // a request that opens a subscription to news, presenting ELSEWHERE with what its transport carried
    private void SubscribeElsewhere(string connectionHandle, (uint CallId, string Carried) request)
    {
        _transport.Carrying(connectionHandle, (EnvelopeCodec.WriteEnvelope(Presenting(SubscribingOf(request.CallId), Credential.Elsewhere())), request.Carried));
    }

    // the credentials' sessions a router keeps, and those of them timed, as its gauges count them
    private static Dictionary<string, long> KeptOf((long Kept, long Timed) counts)
    {
        return new Dictionary<string, long> { ["credentialSessions"] = counts.Kept, ["timedCredentialSessions"] = counts.Timed };
    }

    // what the router's gauges count of them now
    private async Task<Dictionary<string, long>> KeptCounts()
    {
        return Among((await Router.Gauges().WaitAsync(Patience, Cancelled)).Counts, KeptOf((0, 0)));
    }

    private async Task AdvanceBy(long milliseconds)
    {
        _time.Advance(TimeSpan.FromMilliseconds(milliseconds));
        await Settle();
    }

    // holds the router's scheduler until `release` is set: what is posted meanwhile runs after, in
    // the order it came
    private void Hold(ManualResetEventSlim release)
    {
        _scheduler.Post(() =>
        {
            release.Wait(Patience);
        });
    }

    // the reached-at-keep window, without a verifier rejecting a credential already at its end
    private async Task ReachedAtKeep()
    {
        var now = _time.GetUtcNow().ToUnixTimeMilliseconds();
        var identifier = new SessionIdentifier { Id = "ada" };

        Start(new RouterServerOptions
        {
            SessionOf = (request, _) =>
            {
                return ValueTask.FromResult<CallSession?>(new CallSession
                {
                    Identifier = identifier,
                    End = now + (request.Header.CallId == 5 ? 5_000 : 0),
                });
            },
        });
        _transport.Open(First);
        EchoOf((_, response) =>
        {
            return response.Answer("renewed");
        });
        NotifierOf(async (request, response) =>
        {
            if (request.Payload == "forget")
            {
                await response.RegisterNotification();
                Assert.True(await Router.Unsubscribe(new CallAddress(1, First)));
                await response.Fail(Failure.OfApplication(1));

                return;
            }

            // ! the renewal's arrival precedes the end's post, in this same scheduler turn
            Deliver(First, RequestOf(5));
            await response.RegisterNotification();
            await response.Answer("ok");
        });

        Deliver(First, SubscribingOf(1, "forget"));
        await Settle();
        Assert.Equal(["first failure 1 1"], SentSince());
        Assert.Equal(KeptOf((0, 0)), await KeptCounts());

        Deliver(First, SubscribingOf(3, "renew"));
        await Settle();
        Assert.Equal(["first result 3 ok", "first result 5 renewed"], SentSince());
        Assert.Equal(KeptOf((1, 1)), await KeptCounts());
        await AdvanceBy(4_999);
        Assert.Empty(SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 3 SessionRequired"], SentSince());
        Assert.Empty(Reported());
    }

    // the roles a session's claims name, as an application's filter reads them; none in no session
    private static List<string?> RolesOf(CallSession? session)
    {
        return session?.Data is JsonElement claims && claims.TryGetProperty("roles", out var roles) && roles.ValueKind == JsonValueKind.Array
            ? [.. roles.EnumerateArray().Select((role) =>
            {
                return role.GetString();
            })]
            : [];
    }

    // a client of a server subscribed to news in no session: what notifies it, what it heard, and
    // when it heard "to all"
    private static async Task<(INotificationResolver<string> News, List<string> Heard, Task Last)> SubscribedInNone(ServiceLink link)
    {
        var heard = new List<string>();
        var last = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var news = link.Server.Services.GetNotificationResolver(News, new NotificationResolverDependencies<string, string, string> { Serializer = Text })((_, response) =>
        {
            return response.Answer("subscribed");
        });

        await link.Client.Services.GetNotification(News, new NotificationDependencies<string, string, string> { Serializer = Text }).Register("subscribe", (payload) =>
        {
            heard.Add(payload);

            if (payload == "to all")
            {
                last.SetResult();
            }

            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);

        return (news, heard, last.Task);
    }

    // a call in flight whose session ends by `leave` opens it anew as it is answered, and its own end
    // is the session's; one `isLate` subscribes by its answer alone
    private static async Task PlayOpenedAnew(bool isLate, Func<Reading, Task> leave)
    {
        using var reading = new Reading(isLate);

        reading.Present(SubscribingOf(1), reading.JwtOf("of 120", 120));
        await reading.Answered(1);
        reading.Present(SubscribingOf(3, procedure: Other), reading.JwtOf("of 30", 30));
        await reading.Entered.WaitAsync(Patience, Cancelled);
        await leave(reading).WaitAsync(Patience, Cancelled);
        reading.Release();
        await reading.Answered(3);

        var before = reading.Failed();

        Assert.Equal(["of 30 until 30"], await reading.Reads(Other));
        await reading.AdvanceBy((30 * Minute) - 1);
        Assert.Equal(before, reading.Failed());
        await reading.AdvanceBy(1);
        Assert.Equal([.. before, "first failure 3 SessionRequired"], reading.Failed());
        Assert.Empty(reading.Errors);
    }

    // definition

    [Fact]
    public async Task Keeps_the_latest_credential_end_across_subscriptions_and_clears_its_timers_when_the_connection_closes()
    {
        StartVerifying((carried, _) =>
        {
            return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession
            {
                Id = "ada",
                End = carried == "none" ? null : _time.GetUtcNow().ToUnixTimeMilliseconds() + long.Parse(carried, System.Globalization.CultureInfo.InvariantCulture),
            });
        });
        _transport.Open(Second);

        NotificationResolverCallback<string, string> subscribe = async (_, response) =>
        {
            await response.RegisterNotification();
            await response.Answer("ok");
        };

        NotifierOf(subscribe);
        NotifierOf(subscribe, Other);

        SubscribeElsewhere(First, (1, "1000"));
        await Settle();
        _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(Presenting(SubscribingOf(3, "in", Other), Credential.Elsewhere())), "2000"));
        await Settle();
        SubscribeElsewhere(Second, (1, "3000"));
        await Settle();

        Assert.Equal(["first result 1 ok", "first result 3 ok", "second result 1 ok"], SentSince());
        await AdvanceBy(1_000);
        Assert.Empty(SentSince());
        Deliver(First, CancelOf(1));
        await Settle();
        SubscribeElsewhere(First, (5, "none"));
        await Settle();

        Assert.Equal(["first result 5 ok"], SentSince());
        Assert.Equal(KeptOf((2, 1)), await KeptCounts());
        DeliverElsewhere(First, (7, "500"));
        await Settle();
        Assert.Equal(["first result 7 ada"], SentSince());

        _transport.Closed(First);
        await Settle();

        Assert.Equal(KeptOf((1, 1)), await KeptCounts());
        await AdvanceBy(2_000);

        Assert.Equal(["second failure 1 SessionRequired"], SentSince());
        Assert.Equal(KeptOf((0, 0)), await KeptCounts());
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Keeps_a_credential_s_session_from_its_first_subscription_on_a_connection_to_its_last_timing_its_end_meanwhile_its_connection_s_session_it_never_keeps()
    {
        StartKeeping();
        NotifierOf(
            (_, response) =>
            {
                return response.Answer("ok");
            },
            Other);

        SubscribeElsewhere(First, (1, "ada +1000"));
        _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(Presenting(SubscribingOf(7, "in", Other), Credential.Elsewhere())), "ada +1000"));
        await Settle();
        Deliver(First, SubscribingOf(3));
        await Settle();
        Assert.Equal(["first result 1 ok", "first result 7 ok", "first result 3 ok"], SentSince());
        Assert.Equal(KeptOf((1, 1)), await KeptCounts());

        // its first subscription gone, it is kept still, and timed
        Deliver(First, CancelOf(1));
        await Settle();
        Assert.Equal(KeptOf((1, 1)), await KeptCounts());

        // its last subscription gone, it is kept no more, nor timed
        Deliver(First, CancelOf(7));
        await AdvanceBy(1_000);
        Assert.Empty(SentSince());
        Assert.Equal(KeptOf((0, 0)), await KeptCounts());

        // kept anew, it ends at its end, its connection's own subscription staying
        SubscribeElsewhere(First, (5, "ada +2000"));
        await Settle();
        await AdvanceBy(1_999);
        Assert.Equal(["first result 5 ok"], SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 5 SessionRequired"], SentSince());
        Assert.Equal(["first 3"], await SubscribedTo(News));
    }

    [Fact]
    public async Task Times_an_end_past_a_timer_s_ceiling_in_steps_the_wall_clock_read_again_at_each_due_and_ends_it_at_once_once_reached_no_timer_armed()
    {
        var clock = new SetBack(_time);

        StartKeeping(clock);

        SubscribeElsewhere(First, (1, "ada +2147484647"));
        await Settle();
        Assert.Equal(["first result 1 ok"], SentSince());
        await AdvanceBy(2_147_483_647);

        // a wall clock set back by hand takes effect at the next due: read again, never counted down
        clock.By = TimeSpan.FromSeconds(-1);
        await AdvanceBy(1_000);
        Assert.Empty(SentSince());
        await AdvanceBy(999);
        Assert.Empty(SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 1 SessionRequired"], SentSince());
        clock.By = TimeSpan.Zero;

        // reached while the call that subscribed it was in flight: kept as its answer goes, it ends
        // then, behind that answer
        SubscribeElsewhere(First, (3, "bob +1000"));
        _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(Presenting(SubscribingOf(5, "hold"), Credential.Elsewhere())), "cyd +1000"));
        await Settle();
        await AdvanceBy(1_000);
        Assert.Equal(["first result 3 ok", "first failure 3 SessionRequired"], SentSince());
        _released.SetResult();
        await Settle();
        Assert.Equal(["first result 5 ok", "first failure 5 SessionRequired"], SentSince());
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Hands_the_filter_one_subscriber_its_connection_and_its_session_its_data_its_end_and_its_identifier()
    {
        var seen = new List<Subscriber>();
        var end = _time.GetUtcNow().ToUnixTimeMilliseconds() + (60 * Minute);

        StartVerifying((carried, _) =>
        {
            return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession { Id = carried, Data = $"{carried}'s", End = end });
        });
        NotifierOf((_, response) =>
        {
            return response.Answer("subscribed");
        });
        Deliver(First, SubscribingOf(1));
        SubscribeElsewhere(First, (3, "ada"));
        await Settle();

        await Router.Notify(BytesOf("to none"), new NotifyRequest
        {
            Procedure = News.Address,
            Filter = (subscriber) =>
            {
                seen.Add(subscriber);

                return false;
            },
        }).WaitAsync(Patience, Cancelled);

        // * its subscriber alone: nothing of the subscription's call reaches a filter
        Assert.Equal(
            [
                new Subscriber { ConnectionHandle = First },
                new Subscriber
                {
                    ConnectionHandle = First,
                    Session = new CallSession { Data = "ada's", End = end, Identifier = new SessionIdentifier { Id = "ada" } },
                },
            ],
            seen);
    }

    [Fact]
    public async Task Hands_the_filter_no_session_for_a_subscription_held_in_none()
    {
        await using var link = await ServiceLink.Open();
        var (news, heard, last) = await SubscribedInNone(link);
        var seen = new List<Subscriber>();

        await news.Notify("to admins", new NotifyOptions
        {
            Filter = (subscriber) =>
            {
                seen.Add(subscriber);

                return RolesOf(subscriber.Session).Contains("admin");
            },
        }).WaitAsync(Patience, Cancelled);
        await news.Notify("to all").WaitAsync(Patience, Cancelled);
        await last.WaitAsync(Patience, Cancelled);

        Assert.Equal([new Subscriber { ConnectionHandle = ServiceLink.Handle }], seen);
        Assert.Equal(["to all"], heard);
    }

    [Fact]
    public async Task Hands_the_filter_the_connection_s_session_as_it_is_when_the_notification_goes()
    {
        await using var link = await ServiceLink.Open();
        var (news, heard, last) = await SubscribedInNone(link);
        var sessions = link.Server.Sessions;
        var seen = new List<CallSession?>();

        Task NotifyAda(string payload)
        {
            return news.Notify(payload, new NotifyOptions
            {
                Filter = (subscriber) =>
                {
                    seen.Add(subscriber.Session);

                    return subscriber.Session?.Data is "ada";
                },
            }).WaitAsync(Patience, Cancelled);
        }

        await NotifyAda("before");
        sessions.Set(sessions.Create(ServiceLink.Handle) with { Data = "ada" });
        await NotifyAda("as ada");
        sessions.UpdateData(sessions.Create(ServiceLink.Handle) with { Data = "bob" });
        await NotifyAda("as bob");

        // a new session, in place of the one before
        sessions.Set(sessions.Create(ServiceLink.Handle) with { Data = "ada" });
        await NotifyAda("as ada again");
        await news.Notify("to all").WaitAsync(Patience, Cancelled);
        await last.WaitAsync(Patience, Cancelled);

        Assert.Equal([null, new CallSession { Data = "ada" }, new CallSession { Data = "bob" }, new CallSession { Data = "ada" }], seen);
        Assert.Equal(["as ada", "as ada again", "to all"], heard);
        Assert.Empty(link.Reported);
    }

    [Fact]
    public async Task Keeps_the_data_of_the_JWT_whose_end_the_session_keeps_in_either_order_they_settle_while_it_is_kept()
    {
        foreach (var isReversed in new[] { false, true })
        {
            using var reading = new Reading();

            await reading.RenewInFlight((("of 120", 120), ("of 90", 90)), isReversed);

            Assert.Equal(["of 120 until 120"], await reading.Reads(News));
            Assert.Empty(reading.Errors);
        }
    }

    [Fact]
    public async Task Keeps_the_data_of_the_JWT_that_ends_last_when_one_that_ends_sooner_is_presented_after_it()
    {
        using var reading = new Reading();

        reading.Present(SubscribingOf(1), reading.JwtOf("of 60", 60));
        await reading.Answered(1);
        Assert.Equal(["of 60 until 60"], await reading.Reads(News));

        reading.Present(RequestOf(3), reading.JwtOf("of 120", 120));
        await reading.Answered(3);
        Assert.Equal(["of 120 until 120"], await reading.Reads(News));

        reading.Present(RequestOf(5), reading.JwtOf("of 30", 30));
        await reading.Answered(5);
        Assert.Equal(["of 120 until 120"], await reading.Reads(News));
    }

    [Fact]
    public async Task Keeps_the_data_of_the_JWT_that_ends_last_when_one_that_ends_sooner_subscribes()
    {
        using var reading = new Reading();

        reading.Present(SubscribingOf(1), reading.JwtOf("of 120", 120));
        await reading.Answered(1);
        reading.Present(SubscribingOf(3, procedure: Other), reading.JwtOf("of 30", 30));
        await reading.Entered.WaitAsync(Patience, Cancelled);
        Assert.Equal(["of 120 until 120"], await reading.Reads(Other));

        reading.Release();
        await reading.Answered(3);
        Assert.Equal(["of 120 until 120"], await reading.Reads(Other));
        Assert.Equal(["of 120 until 120"], await reading.Reads(News));
    }

    [Fact]
    public async Task Gives_a_session_the_data_of_the_JWT_presented_last_when_two_end_together_in_either_order_they_settle_while_it_is_kept()
    {
        foreach (var isReversed in new[] { false, true })
        {
            using var reading = new Reading();

            await reading.RenewInFlight((("presented first", 60), ("presented last", 60)), isReversed);

            Assert.Equal(["presented last until 60"], await reading.Reads(News));
        }
    }

    [Fact]
    public async Task Takes_nothing_of_a_credential_that_settled_before_its_session_was_kept()
    {
        using var reading = new Reading();

        reading.Present(RequestOf(1), reading.JwtOf("of 120", 120));
        await reading.Answered(1);
        reading.Present(SubscribingOf(3), reading.JwtOf("of 60", 60));
        await reading.Answered(3);
        Assert.Equal(["of 60 until 60"], await reading.Reads(News));

        // presented after the one that opens its session, and settled before it
        using var carrying = new Reading();

        carrying.Carry(SubscribingOf(1), "opening");
        carrying.Carry(RequestOf(3), "settled before");
        await carrying.Verify("settled before", 120);
        await carrying.Answered(3);
        await carrying.Verify("opening", 60);
        await carrying.Answered(1);
        Assert.Equal(["opening until 60"], await carrying.Reads(News));
    }

    [Fact]
    public async Task Gives_an_ELSEWHERE_s_session_what_its_verifier_made_of_the_call_that_came_last_its_end_none_or_sooner_in_either_order_they_settle_while_it_is_kept()
    {
        foreach (var isReversed in new[] { false, true })
        {
            foreach (var minutes in new int?[] { null, 10 })
            {
                using var reading = new Reading();

                async Task SettleLast()
                {
                    await reading.Verify("came last", minutes);
                    await reading.Answered(5);
                }

                reading.Carry(SubscribingOf(1), "kept");
                await reading.Verify("kept", 60);
                await reading.Answered(1);
                reading.Carry(RequestOf(3), "came first");
                reading.Carry(RequestOf(5), "came last");

                if (isReversed)
                {
                    await SettleLast();
                }

                await reading.Verify("came first", 90);
                await reading.Answered(3);

                if (!isReversed)
                {
                    await SettleLast();
                }

                Assert.Equal([minutes is null ? "came last until none" : "came last until 90"], await reading.Reads(News));
            }
        }
    }

    [Fact]
    public async Task Hands_the_filter_an_ELSEWHERE_s_session_with_no_data_once_the_credential_that_gave_it_has_ended_and_with_the_next_call_s_data_after()
    {
        using var reading = new Reading();

        reading.Carry(SubscribingOf(1), "of 480");
        await reading.Verify("of 480", 480);
        await reading.Answered(1);
        reading.Carry(RequestOf(3), "of 10");
        await reading.Verify("of 10", 10);
        await reading.Answered(3);
        await reading.AdvanceBy((10 * Minute) - 1);
        Assert.Equal(["of 10 until 480"], await reading.Reads(News));

        await reading.AdvanceBy(1);
        Assert.Equal(
            [
                new CallSession
                {
                    End = reading.EndOf(480),
                    Identifier = new SessionIdentifier { Id = "ada" },
                },
            ],
            await reading.SessionsRead(News));

        reading.Carry(RequestOf(5), "of 31");
        await reading.Verify("of 31", 31);
        await reading.Answered(5);
        Assert.Equal(["of 31 until 480"], await reading.Reads(News));
    }

    [Fact]
    public async Task Hands_the_filter_the_call_s_own_session_once_its_session_ended_before_its_answer()
    {
        using var reading = new Reading();

        reading.Present(SubscribingOf(1), reading.JwtOf("of 120", 120));
        await reading.Answered(1);
        reading.Present(SubscribingOf(3, procedure: Other), reading.JwtOf("of 30", 30));
        await reading.Entered.WaitAsync(Patience, Cancelled);
        Assert.Equal(["of 120 until 120"], await reading.Reads(Other));

        await reading.Router.EndSession(Grace).WaitAsync(Patience, Cancelled);
        Assert.Equal(["first failure 1 SessionRequired"], reading.Failed());
        Assert.Equal(["of 30 until 30"], await reading.Reads(Other));

        // nor is it read past that end, its call still in flight
        await reading.AdvanceBy(30 * Minute);
        Assert.Equal(["no data until 30"], await reading.Reads(Other));
    }

    [Fact]
    public Task Ends_a_session_opened_anew_with_the_credential_that_opened_it_never_with_the_end_kept_before()
    {
        return PlayOpenedAnew(isLate: false, (reading) =>
        {
            return reading.Router.EndSession(Grace);
        });
    }

    [Fact]
    public Task Ends_a_session_opened_anew_with_the_credential_that_opened_it_its_last_subscription_gone_before_the_answer()
    {
        return PlayOpenedAnew(isLate: true, async (reading) =>
        {
            Assert.True(await reading.Router.Unsubscribe(new CallAddress(1, First)));
            Assert.Equal(0, (await reading.Router.Gauges()).Counts["credentialSessions"]);
        });
    }

    [Fact]
    public async Task Gives_a_session_nothing_of_a_JWT_its_relay_verified_for_a_destination_alone_neither_its_data_nor_its_end()
    {
        // a later end, then the same end, which the one presented last would take
        foreach (var minutes in new[] { 120, 60 })
        {
            using var reading = new Reading();

            reading.Present(SubscribingOf(1), reading.JwtOf("here", 60));
            await reading.Answered(1);
            reading.Present(To(7, RequestOf(3)), reading.JwtOf("there", minutes, new() { ["aud"] = Destination, ["roles"] = Admin }));
            await reading.Answered(3);

            // it crossed, its call run with its own data and its own end
            Assert.Equal([First, Second, First], reading.ConnectionsSent());
            Assert.Equal([$"there until {minutes}"], reading.Routed);
            Assert.Equal(["here until 60"], await reading.Reads(News));

            await reading.AdvanceBy((60 * Minute) - 1);
            Assert.Empty(reading.Failed());
            await reading.AdvanceBy(1);
            Assert.Equal(["first failure 1 SessionRequired"], reading.Failed());
            Assert.Empty(reading.Errors);
        }
    }

    [Fact]
    public async Task Gives_a_session_the_data_and_the_end_of_a_JWT_its_relay_verified_once_its_audience_names_this_side_too()
    {
        using var reading = new Reading();
        var aud = new[] { Audience, Destination };

        reading.Present(SubscribingOf(1), reading.JwtOf("first", 60, new() { ["aud"] = aud }));
        await reading.Answered(1);
        reading.Present(To(7, RequestOf(3)), reading.JwtOf("second", 120, new() { ["aud"] = aud, ["roles"] = Admin }));
        await reading.Answered(3);
        Assert.Equal([First, Second, First], reading.ConnectionsSent());
        Assert.Equal(["second until 120"], await reading.Reads(News));

        await reading.AdvanceBy(61 * Minute);
        await reading.Router.Notify(BytesOf("to admins"), new NotifyRequest
        {
            Procedure = News.Address,
            Filter = (subscriber) =>
            {
                return RolesOf(subscriber.Session).Contains("admin");
            },
        }).WaitAsync(Patience, Cancelled);
        Assert.Equal(["first notification 1 to admins"], reading.Sent().Skip(3));

        await reading.AdvanceBy(59 * Minute);
        Assert.Equal(["first failure 1 SessionRequired"], reading.Failed());
        Assert.Empty(reading.Errors);
    }

    [Fact]
    public async Task Gives_an_ELSEWHERE_s_session_what_its_verifier_made_of_a_relayed_call()
    {
        using var reading = new Reading();

        reading.Carry(SubscribingOf(1), "here");
        await reading.Verify("here", 60);
        await reading.Answered(1);
        reading.Carry(To(7, RequestOf(3)), "relayed");
        await reading.Verify("relayed", 120);
        await reading.Answered(3);
        Assert.Equal([First, Second, First], reading.ConnectionsSent());
        Assert.Equal(["relayed until 120"], await reading.Reads(News));
    }

    [Fact]
    public async Task Leaves_out_a_role_withdrawn_while_its_token_still_holds_once_the_hook_and_the_filter_read_it_withdrawn()
    {
        var withdrawn = new HashSet<string>();
        var entered = new TaskCompletionSource();
        var token = Credential.Jwt(SignedOf(new Dictionary<string, object>
        {
            ["aud"] = Audience,
            ["exp"] = _time.GetUtcNow().ToUnixTimeSeconds() + 3_600,
            ["iss"] = Issuer,
            ["jti"] = "one",
            ["roles"] = Admin,
            ["sub"] = "grace",
        }));

        bool IsAdmin(CallSession? session)
        {
            return session?.Data is JsonElement claims
                && !(claims.TryGetProperty("jti", out var jti) && withdrawn.Contains(jti.GetString() ?? string.Empty))
                && RolesOf(session).Contains("admin");
        }

        Start(new RouterServerOptions
        {
            Credentials = new Credentials { Audiences = [Audience], Keys = [new JwtKey { Algorithm = JwtAlgorithm.Hs256, Issuer = Issuer, Jwk = Jwk }] },
        });
        _transport.Open(First);

        var dependencies = new NotificationResolverDependencies<string, string, string>
        {
            BeforeRequest = new BeforeRequest((request) =>
            {
                return IsAdmin(request.Session);
            }),
            Serializer = Text,
        };
        var toAdmins = new NotifyOptions
        {
            Filter = (subscriber) =>
            {
                return IsAdmin(subscriber.Session);
            },
        };
        var news = Services.GetNotificationResolver(News, dependencies)((_, response) =>
        {
            return response.Answer("subscribed");
        });
        var flash = Services.GetNotificationResolver(Other, dependencies)(async (_, response) =>
        {
            entered.SetResult();
            await _released.Task;
            await response.Answer("subscribed");
        });

        Deliver(First, Presenting(SubscribingOf(1), token));
        await Settle();

        // admitted while the role holds, and answered once it is withdrawn
        Deliver(First, Presenting(SubscribingOf(3, procedure: Other), token));
        await entered.Task.WaitAsync(Patience, Cancelled);
        await news.Notify("to admins", toAdmins).WaitAsync(Patience, Cancelled);
        withdrawn.Add("one");
        await news.Notify("to admins, withdrawn", toAdmins).WaitAsync(Patience, Cancelled);
        await news.Notify("to all").WaitAsync(Patience, Cancelled);
        await Router.EndSession(Grace).WaitAsync(Patience, Cancelled);
        _released.SetResult();
        await Settle();
        await flash.Notify("to admins, withdrawn", toAdmins).WaitAsync(Patience, Cancelled);
        await flash.Notify("to all").WaitAsync(Patience, Cancelled);
        Deliver(First, Presenting(SubscribingOf(5), token));
        await Settle();

        Assert.Equal(
            [
                "first result 1 subscribed",
                "first notification 1 to admins",
                "first notification 1 to all",
                "first failure 1 SessionRequired",
                "first result 3 subscribed",
                "first notification 3 to all",
                "first failure 5 AccessDenied",
            ],
            SentSince());
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Holds_one_subscription_a_procedure_per_session_of_a_connection_its_connection_s_and_each_credential_s_each_notified_alone_and_ends_a_credential_s_by_its_identifier()
    {
        var bob = new SessionIdentifier { Id = "bob" };

        StartVerifying((carried, _) =>
        {
            return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession { Id = carried });
        });
        NotifierOf((_, response) =>
        {
            return response.Answer("subscribed");
        });

        Deliver(First, SubscribingOf(1));
        SubscribeElsewhere(First, (3, "ada"));
        SubscribeElsewhere(First, (5, "bob"));
        SubscribeElsewhere(First, (7, "ada"));
        await Settle();

        // ada's second call is answered, its session holding its one subscription already
        Assert.Equal(
            ["first result 1 subscribed", "first result 3 subscribed", "first result 5 subscribed", "first result 7 subscribed"],
            SentSince());

        await Router.Notify(BytesOf("to ada"), new NotifyRequest
        {
            Procedure = News.Address,
            Filter = (subscriber) =>
            {
                return subscriber.Session?.Identifier?.Id == "ada";
            },
        }).WaitAsync(Patience, Cancelled);
        await Router.Notify(BytesOf("to all"), new NotifyRequest { Procedure = News.Address }).WaitAsync(Patience, Cancelled);
        await Router.EndSession(bob).WaitAsync(Patience, Cancelled);

        // none keeps it now: it ends nothing
        await Router.EndSession(bob).WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal(
            [
                "first notification 3 to ada",
                "first notification 1 to all",
                "first notification 3 to all",
                "first notification 5 to all",
                "first failure 5 SessionRequired",
            ],
            SentSince());
        Assert.Equal(["first 1", "first 3"], await SubscribedTo(News));
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Ends_nothing_in_the_turn_after_its_end_was_reached_for_a_session_forgotten_or_renewed_meanwhile()
    {
        using var renewing = new ManualResetEventSlim();
        using var forgetting = new ManualResetEventSlim();

        StartKeeping();

        // renewed: a call resolved as its end was reached settles before that end is taken, and
        // arms its timer
        SubscribeElsewhere(First, (1, "ada +1000"));
        await Settle();
        Hold(renewing);
        DeliverElsewhere(First, (3, "ada +5000"));
        _time.Advance(TimeSpan.FromMilliseconds(1_000));
        renewing.Set();
        await Settle();
        Assert.Equal(["first result 1 ok", "first result 3 ada 5000"], SentSince());
        await AdvanceBy(4_999);
        Assert.Empty(SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 1 SessionRequired"], SentSince());

        // forgotten: its last subscription cancelled as its end was reached, and a call that
        // resolved before subscribes it anew, with its own end, before that end is taken
        _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(Presenting(SubscribingOf(5, "late"), Credential.Elsewhere())), "bob +5000"));
        SubscribeElsewhere(First, (7, "bob +1000"));
        await Settle();
        Hold(forgetting);
        _time.Advance(TimeSpan.FromMilliseconds(1_000));
        Deliver(First, CancelOf(7));
        _released.SetResult();
        forgetting.Set();
        await Settle();
        Assert.Equal(["first result 7 ok", "first result 5 ok"], SentSince());
        await AdvanceBy(3_999);
        Assert.Empty(SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 5 SessionRequired"], SentSince());
        Assert.Empty(Reported());

        using var reached = new RouterServerTests();
        await reached.ReachedAtKeep();
    }

    [Fact]
    public async Task Moves_a_kept_session_s_end_to_the_later_of_the_two_in_whatever_order_calls_resolve_its_timer_armed_anew_a_call_runs_with_the_end_kept()
    {
        StartKeeping();

        SubscribeElsewhere(First, (1, "ada +1000"));
        await Settle();
        DeliverElsewhere(First, (3, "ada +5000"));
        await Settle();
        DeliverElsewhere(First, (5, "ada +2000"));
        await Settle();

        // the later end, whichever came first, and the call that brought an earlier one runs with it
        Assert.Equal(["first result 1 ok", "first result 3 ada 5000", "first result 5 ada 5000"], SentSince());

        // another connection keeps nothing of it: its call runs with its own end
        _transport.Open(Second);
        DeliverElsewhere(Second, (1, "ada +2000"));
        await Settle();
        Assert.Equal(["second result 1 ada 2000"], SentSince());
        await AdvanceBy(1_000);
        await AdvanceBy(3_999);
        Assert.Empty(SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 1 SessionRequired"], SentSince());

        // a session not kept runs with its own end
        DeliverElsewhere(First, (7, "ada +3000"));
        await Settle();
        Assert.Equal(["first result 7 ada 3000"], SentSince());

        // a call that resolved before the session was kept brings its end as it subscribes in it
        NotifierOf(
            (_, response) =>
            {
                return response.Answer("ok");
            },
            Other);
        _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(Presenting(SubscribingOf(9, "late"), Credential.Elsewhere())), "ada +9000"));
        await Settle();
        _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(Presenting(SubscribingOf(11, "in", Other), Credential.Elsewhere())), "ada +3000"));
        await Settle();
        _released.SetResult();
        await Settle();
        Assert.Equal(["first result 11 ok", "first result 9 ok"], SentSince());
        await AdvanceBy(8_999);
        Assert.Empty(SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 11 SessionRequired", "first failure 9 SessionRequired"], SentSince());
    }

    [Fact]
    public async Task Moves_the_end_of_a_session_kept_by_a_call_whose_credential_renews_it_and_by_none_that_settles_once_its_call_ended()
    {
        var late = new TaskCompletionSource<ElsewhereSession?>();

        Start(new RouterServerOptions
        {
            Credentials = new Credentials
            {
                Verify = (request, _) =>
                {
                    var carried = request.Carried;
                    var after = long.Parse(carried.Split('+')[1], System.Globalization.CultureInfo.InvariantCulture);
                    var session = new ElsewhereSession { Id = "ada", End = _time.GetUtcNow().ToUnixTimeMilliseconds() + after };

                    return carried.StartsWith("late", StringComparison.Ordinal) ? new ValueTask<ElsewhereSession?>(late.Task) : ValueTask.FromResult<ElsewhereSession?>(session);
                },
            },
        });
        _transport.Open(First);
        NotifierOf(async (_, response) =>
        {
            await response.RegisterNotification();
            await response.Answer("ok");
        });
        EchoOf((_, response) =>
        {
            return response.Answer("ok");
        });

        SubscribeElsewhere(First, (1, "ada +1000"));
        await Settle();

        // a call that ended as its credential resolved moves nothing, whatever it settles to
        DeliverElsewhere(First, (3, "late +9000"));
        await Settle();
        Deliver(First, CancelOf(3));
        await Settle();
        late.SetResult(new ElsewhereSession { Id = "ada", End = _time.GetUtcNow().ToUnixTimeMilliseconds() + 9_000 });

        // one that renews it moves its end
        DeliverElsewhere(First, (5, "ada +2000"));
        await Settle();
        Assert.Equal(["first result 1 ok", "first result 5 ok"], SentSince());
        await AdvanceBy(1_999);
        Assert.Empty(SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 1 SessionRequired"], SentSince());
    }

    [Fact]
    public async Task Ends_a_session_by_its_identifier_on_every_connection_that_keeps_it_and_forgets_those_of_a_connection_that_closes()
    {
        StartKeeping();
        _transport.Open(Second);
        _transport.Open(Third);

        SubscribeElsewhere(First, (1, "ada +1000"));
        SubscribeElsewhere(Second, (1, "ada +1000"));
        SubscribeElsewhere(Third, (1, "ada +1000"));
        SubscribeElsewhere(First, (3, "bob +1000"));
        await Settle();
        _transport.Closed(Third);
        await Settle();
        SentSince();

        await Router.EndSession(new SessionIdentifier { Id = "ada" }).WaitAsync(Patience, Cancelled);
        await Settle();
        Assert.Equal(["first failure 1 SessionRequired", "second failure 1 SessionRequired"], SentSince().Order(StringComparer.Ordinal));

        // an identifier none keeps ends nothing; what was kept ends no more at its end
        await Router.EndSession(new SessionIdentifier { Id = "cyd" }).WaitAsync(Patience, Cancelled);
        await AdvanceBy(1_000);
        Assert.Equal(["first failure 3 SessionRequired"], SentSince());
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Asks_verify_once_per_request_with_exactly_what_its_transport_carried_and_a_live_signal_never_for_none_OPAQUE_or_an_ELSEWHERE_that_carried_nothing()
    {
        var asked = new List<(string Carried, bool IsLive)>();

        StartVerifying((carried, signal) =>
        {
            asked.Add((carried, signal.CanBeCanceled && !signal.IsCancellationRequested));

            return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession { Id = "ada" });
        });

        // in one job of the router's scheduler, so no job of its own comes between two deliveries
        _scheduler.Post(() =>
        {
            DeliverElsewhere(First, (1, " Interop  sub=ada "));

            // what a request presenting none, OPAQUE or a JWT carried stands for nothing
            _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(RequestOf(3)), Carried));
            _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(Presenting(RequestOf(5), Token)), Carried));
            _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(Presenting(RequestOf(9), Credential.Jwt("a.b.c"))), Carried));
            Deliver(First, Presenting(RequestOf(7), Credential.Elsewhere()));
        });
        await Settle();

        var failures = _transport.Sent
            .Where((entry) =>
            {
                return entry.Envelope.Failure is not null;
            })
            .Select((entry) =>
            {
                return $"{entry.Envelope.Header.CallId} {entry.Envelope.Failure!.Detail}";
            })
            .ToList();
        var answers = SentSince();

        int At(uint callId)
        {
            return answers.FindIndex((answer) =>
            {
                return answer.Split(' ')[2] == callId.ToString(CultureInfo.InvariantCulture);
            });
        }

        Assert.Equal([(" Interop  sub=ada ", true)], asked);
        Assert.Equal(
            ["first failure 5 SessionRequired", "first failure 7 SessionRequired", "first failure 9 CredentialUnsupported", "first result 1 ada", "first result 3 none"],
            answers.Order(StringComparer.Ordinal));

        // * the refusals in the turns their requests came, in their order, and a later request's
        // refusal before the answer a resolver gives at once, which it is handed in a later turn
        // (decision 0010); 3 and 7 keep no order between them
        Assert.True(At(5) < At(9));
        Assert.True(At(9) < At(3));
        Assert.True(At(9) < At(7));

        // 3 before 1 and 7 before 1 are what this side's turns give, not an order the spec states
        Assert.True(At(3) < At(1));
        Assert.True(At(7) < At(1));
        Assert.Equal(["5 the credential does not hold", "9 OPAQUE, ELSEWHERE", "7 no credential came"], failures);
    }

    [Fact]
    public async Task Resolves_an_ELSEWHERE_whose_verifier_settles_at_once_in_a_later_turn_answering_a_request_presenting_none_delivered_behind_it_first()
    {
        StartVerifying((_, _) =>
        {
            return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession { Id = "ada" });
        });

        // in one job of the router's scheduler: the router takes both before either is answered
        _scheduler.Post(() =>
        {
            DeliverElsewhere(First, (1, Carried));
            Deliver(First, RequestOf(3));
        });
        await Settle();

        Assert.Equal(["first result 3 none", "first result 1 ada"], SentSince());
    }

    [Fact]
    public async Task A_cancel_and_a_close_during_resolution_abort_the_signal_and_what_the_verifier_settles_to_after_is_dropped_in_silence()
    {
        var pending = new List<(TaskCompletionSource<ElsewhereSession?> Settling, CancellationToken Signal)>();

        StartVerifying((_, signal) =>
        {
            var settling = new TaskCompletionSource<ElsewhereSession?>();

            pending.Add((settling, signal));

            return new ValueTask<ElsewhereSession?>(settling.Task);
        });
        _transport.Open(Second);

        DeliverElsewhere(First, (1, Carried));
        DeliverElsewhere(First, (3, Carried));
        DeliverElsewhere(Second, (1, Carried));
        await Settle();
        Deliver(First, CancelOf(1));
        _transport.Closed(Second);
        await Settle();

        // the call beside the cancelled one resolves on
        Assert.Equal(
            [true, false, true],
            pending.Select((call) =>
            {
                return call.Signal.IsCancellationRequested;
            }));

        // its call id free at once, for a request that opens a new call
        Deliver(First, RequestOf(1));
        await Settle();
        Assert.Equal(["first result 1 none"], SentSince());

        // a session, and a failure, settled once their calls ended: no answer, no report; the one
        // whose call goes on answered as it settles
        pending[0].Settling.SetResult(new ElsewhereSession { Id = "ada" });
        pending[2].Settling.SetException(new InvalidOperationException("this verifier fails, on purpose"));
        pending[1].Settling.SetResult(null);
        await Settle();
        Assert.Equal(["first failure 3 SessionRequired"], SentSince());
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Answers_a_verifier_that_throws_at_once_PROCEDURE_FAILED_and_reports_it_as_one_that_rejects_never_SESSION_REQUIRED()
    {
        var calls = 0;

        StartVerifying((_, _) =>
        {
            calls += 1;

            return calls == 1
                ? throw new InvalidOperationException("thrown")
                : ValueTask.FromException<ElsewhereSession?>(new InvalidOperationException("rejected"));
        });

        DeliverElsewhere(First, (1, Carried));
        await Settle();
        DeliverElsewhere(First, (3, Carried));
        await Settle();

        Assert.Equal(["first failure 1 ProcedureFailed", "first failure 3 ProcedureFailed"], SentSince());
        Assert.Equal(["thrown first", "rejected first"], Reported());
    }

    [Fact]
    public async Task Reports_and_traces_no_carried_value_of_an_ELSEWHERE_only_its_scheme()
    {
        var traced = new List<TracedEnvelope>();
        const string Secret = "Bearer s3cr3t";

        StartVerifying((carried, _) =>
        {
            return carried == Secret
                ? ValueTask.FromException<ElsewhereSession?>(new InvalidOperationException("this verifier fails, on purpose"))
                : ValueTask.FromResult<ElsewhereSession?>(null);
        });
        Router.Debug += (_, envelope) =>
        {
            traced.Add(envelope);
        };

        DeliverElsewhere(First, (1, Secret));
        DeliverElsewhere(First, (3, $"{Secret}!"));
        Deliver(First, Presenting(RequestOf(5), Credential.Elsewhere()));
        await Settle();

        var told = string.Join(
            "\n",
            _errors.Select((error) =>
            {
                return error.Reason.ToString();
            }).Concat(_transport.Sent.Select((entry) =>
            {
                return entry.Envelope.Failure?.Detail ?? "";
            })).Concat(traced.Select((envelope) =>
            {
                return envelope.ToString();
            })));

        Assert.Equal(["first failure 1 ProcedureFailed", "first failure 3 SessionRequired", "first failure 5 SessionRequired"], SentSince());
        Assert.DoesNotContain(Secret, told, StringComparison.Ordinal);

        // each of the three requests traced, by its scheme alone
        Assert.Equal(
            [Credential.Elsewhere(), Credential.Elsewhere(), Credential.Elsewhere()],
            traced.Where((envelope) =>
            {
                return envelope.Header is RequestHeader;
            }).Select((envelope) =>
            {
                return ((RequestHeader)envelope.Header).Credential;
            }));
    }

    [Fact]
    public async Task Fails_a_command_presenting_ELSEWHERE_over_a_transport_that_carries_none_and_a_JWT_command_over_one_not_secure_before_they_go_DESTINATION_UNREACHABLE()
    {
        Start();
        _transport.Open(First);
        _transport.Open(Second);
        _transport.Uncarrying.Add(First);
        _transport.InTheClear.Add(Second);

        async Task<FailureException> Refused((string ConnectionHandle, Credential Credential) command)
        {
            return await Assert.ThrowsAsync<FailureException>(() =>
            {
                var request = CommandOf(command.ConnectionHandle);

                return Router.Request(BytesOf("hi"), request with { Options = request.Options with { Credential = command.Credential } })
                    .WaitAsync(Patience, Cancelled);
            });
        }

        var refusals = new[]
        {
            await Refused((First, Credential.Elsewhere(Carried))),
            await Refused((Second, Credential.Jwt("a.b.c"))),
            await Refused((Second, Credential.Elsewhere(Carried))),
        };

        Assert.All(refusals, (refused) =>
        {
            Assert.Equal(((ushort)ProtocolCode.DestinationUnreachable, FailureOrigin.Local), (refused.Code, refused.Origin));
        });

        // a JWT goes over a transport that carries none, and an ELSEWHERE over one that carries it,
        // beside its envelope
        var jwt = CommandOf(First);
        var elsewhere = CommandOf(Third);

        _transport.Open(Third);
        _ = Router.Request(BytesOf("hi"), jwt with { Options = jwt.Options with { Credential = Credential.Jwt("a.b.c") } });
        _ = Router.Request(BytesOf("ho"), elsewhere with { Options = elsewhere.Options with { Credential = Credential.Elsewhere(Carried) } });
        await Settle();

        // the JWT in its header; the ELSEWHERE its scheme alone, what it stands for beside it
        Assert.Equal(
            [Credential.Jwt("a.b.c"), Credential.Elsewhere()],
            _transport.Sent.Select((entry) =>
            {
                return ((RequestHeader)entry.Envelope.Header).Credential;
            }));
        Assert.Equal(["first request 2 hi", "third request 4 ho"], SentSince());
        Assert.Equal([null, Carried], _transport.Carried);
        Assert.Empty(Reported());
    }

    // spec 13.4, spec/debugging.md 9.3
    [Fact]
    public async Task Refuses_a_command_presenting_a_JWT_with_no_token_an_ELSEWHERE_that_gives_nothing_for_its_transport_to_carry_or_a_scheme_to_come_as_a_programmer_s_error_nothing_sent()
    {
        Start();
        _transport.Open(First);

        foreach (var credential in new[] { Credential.Jwt(""), Credential.Elsewhere(), Credential.Of((CredentialScheme)4, [1]) })
        {
            var request = CommandOf(First);

            await Assert.ThrowsAsync<ArgumentException>(() =>
            {
                return Router.Request(BytesOf("hi"), request with { Options = request.Options with { Credential = credential } })
                    .WaitAsync(Patience, Cancelled);
            });
        }

        await Settle();

        Assert.Empty(SentSince());
    }

    [Fact]
    public void Refuses_as_it_is_built_limits_that_hold_no_header_of_1020_bytes_once_it_takes_a_JWT()
    {
        var small = RouterLimits.Default with { ChunkBytes = 512, MaximumEnvelopeBytes = 1_024 };
        var keys = new Credentials
        {
            Audiences = ["bead-interop"],
            KeySet = new JwtKeySet
            {
                Issuers = ["https://keys.example"],
                Ask = (_, _) =>
                {
                    return ValueTask.FromResult<IReadOnlyList<JwtSetKey>>([]);
                },
            },
        };

        Assert.Throws<ArgumentException>(() =>
        {
            Start(new RouterServerOptions { Credentials = keys, Limits = small });
        });
        Assert.Throws<ArgumentException>(() =>
        {
            Start(new RouterServerOptions { Credentials = keys, Limits = small with { ChunkBytes = 1_024, MaximumEnvelopeBytes = 1_023 } });
        });

        // one that takes no JWT holds them
        Start(new RouterServerOptions
        {
            Credentials = new Credentials
            {
                Verify = (_, _) =>
                {
                    return ValueTask.FromResult<ElsewhereSession?>(null);
                },
            },
            Limits = small,
        });
        Assert.Equal(512, Router.Limits.ChunkBytes);
    }

    // spec 12.2
    [Fact]
    public async Task Judges_its_limits_the_JWT_floor_included_before_its_credentials_its_pacing_and_its_intake()
    {
        const string Answering = "MaximumAnsweringCalls is a whole number from 1 to 2147483647, not 0";
        const string Floor = "the router's limits do not hold together: a side that takes or presents a JWT holds a chunk's envelope and an envelope of 1,024 bytes at least";

        await using var transport = new MemoryTransportServer();
        // keys held to no audience, which its credentials refuse once its limits hold
        var credentials = new Credentials { Keys = [new JwtKey { Algorithm = JwtAlgorithm.Hs256, Issuer = Issuer, Jwk = Jwk }] };
        var answering = RouterLimits.Default with { MaximumAnsweringCalls = 0 };
        var pacing = new PacingLimits { MaximumQueuedNotifications = 0 };
        var intake = new IntakeLimits { MaximumUntakenEnvelopes = 0 };

        foreach (var (options, refusal) in new (RouterServerOptions, string)[]
        {
            (new RouterServerOptions { Credentials = credentials, Limits = answering }, Answering),
            (new RouterServerOptions { Credentials = credentials, Limits = RouterLimits.Default with { ChunkBytes = 1_023, MaximumEnvelopeBytes = 1_024, WindowBytes = 2_046 } }, Floor),
            (new RouterServerOptions { Limits = answering, Pacing = pacing }, Answering),
            (new RouterServerOptions { Intake = intake, Limits = answering }, Answering),
        })
        {
            Assert.Equal(refusal, Assert.Throws<ArgumentException>(() =>
            {
                return new RouterServer(transport, options);
            }).Message);
        }

        // each of the three refused alone
        foreach (var options in new[] { new RouterServerOptions { Credentials = credentials }, new RouterServerOptions { Pacing = pacing }, new RouterServerOptions { Intake = intake } })
        {
            Assert.ThrowsAny<ArgumentException>(() =>
            {
                return new RouterServer(transport, options);
            });
        }
    }

    // spec 13.13.3
    [Fact]
    public async Task Ends_an_authentications_subscriptions_at_a_sooner_end_whose_timer_its_clock_refuses()
    {
        var clock = new RefusingSoonerEnd(_time);
        var exp = clock.GetUtcNow().ToUnixTimeSeconds();

        Start(new RouterServerOptions
        {
            Clock = clock,
            Credentials = new Credentials
            {
                Audiences = [Audience],
                VerifyAccessToken = (request, _) =>
                {
                    var token = request.Token;
                    return ValueTask.FromResult<JsonElement?>(JsonSerializer.SerializeToElement(new
                    {
                        aud = Audience,
                        exp = exp + (token == "initial" ? 600 : 60),
                        iss = Issuer,
                        sub = "ada",
                    }));
                },
            },
        });
        var notify = NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });
        _transport.Open(First);

        Deliver(First, AuthenticationOf(1, "initial"));
        await Settle();
        Assert.IsType<ResultHeader>(Assert.Single(_transport.Sent).Envelope.Header);
        SentSince();
        Deliver(First, SubscribingOf(3));
        await Settle();
        Assert.Equal(["first result 3 ok"], SentSince());

        Deliver(First, AuthenticationOf(5, "shorter"));
        await Settle();
        Assert.Contains("first failure 3 SessionRequired", SentSince());
        Assert.Equal(0, (await Router.Gauges()).Counts["authenticatedSessions"]);

        await notify.Notify("later");
        Assert.Empty(SentSince());
    }

    private sealed class RefusingSoonerEnd(FakeTimeProvider time) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow()
        {
            return time.GetUtcNow();
        }

        public override long GetTimestamp()
        {
            return time.GetTimestamp();
        }

        public override long TimestampFrequency
        {
            get
            {
                return time.TimestampFrequency;
            }
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            if (dueTime == TimeSpan.FromMinutes(1))
            {
                throw new InvalidOperationException("the clock refuses the sooner end");
            }

            return time.CreateTimer(callback, state, dueTime, period);
        }
    }


    [Fact]
    public async Task Counts_the_sessions_its_connections_authenticated_apart_from_those_a_call_s_own_credential_opened()
    {
        var now = _time.GetUtcNow();
        Start(new RouterServerOptions
        {
            Credentials = new Credentials
            {
                Audiences = [Audience],
                Verify = (request, _) =>
                {
                    var carried = request.Carried;
                    return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession
                    {
                        Data = new { sub = carried },
                        End = now.ToUnixTimeMilliseconds() + 300_000,
                        Id = carried,
                    });
                },
                VerifyAccessToken = (request, _) =>
                {
                    var token = request.Token;
                    var claims = new Dictionary<string, object>
                    {
                        ["aud"] = Audience,
                        ["exp"] = now.ToUnixTimeSeconds() + 600,
                        ["iss"] = Issuer,
                        ["sub"] = "ada",
                    };
                    if (token == "sid")
                    {
                        claims.Add("sid", "one");
                    }

                    return ValueTask.FromResult<JsonElement?>(JsonSerializer.SerializeToElement(claims));
                },
            },
        });
        var notify = NotifierOf((_, response) =>
        {
            return response.Answer("ok");
        });
        _transport.Open(First);
        _transport.Open(Second);
        Deliver(First, AuthenticationOf(1, "sid"));
        Deliver(Second, AuthenticationOf(1, "sub"));
        await Settle();
        Assert.Equal(2, (await Router.Gauges()).Counts["authenticatedSessions"]);
        SentSince();
        Deliver(First, SubscribingOf(3));
        _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(Presenting(SubscribingOf(5), Credential.Elsewhere())), "ada"));
        await Settle();
        Assert.Equal(["first result 3 ok", "first result 5 ok"], SentSince());
        var counts = await SessionCounts();
        Assert.Equal([2, 1, 1], counts);

        await Router.EndSession(new SessionIdentifier { Issuer = Issuer, Sub = "ada" });
        await Settle();
        counts = await SessionCounts();
        Assert.Equal([0, 1, 1], counts);
        Assert.Equal(["first failure 3 SessionRequired"], SentSince());
        await notify.Notify("still subscribed");
        await Settle();
        Assert.Equal(["first notification 5 still subscribed"], SentSince());

        await Router.EndSession(new SessionIdentifier { Id = "ada" });
        await Settle();
        Assert.Equal(["first failure 5 SessionRequired"], SentSince());
        counts = await SessionCounts();
        Assert.Equal([0, 0, 0], counts);

        async Task<long[]> SessionCounts()
        {
            var gauges = (await Router.Gauges()).Counts;

            return [gauges["authenticatedSessions"], gauges["credentialSessions"], gauges["timedCredentialSessions"]];
        }
    }


    // spec 13.10
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Keeps_an_application_s_own_session_to_the_later_end_whatever_identifier_it_gives(bool identifiesByIssuer)
    {
        var now = _time.GetUtcNow().ToUnixTimeMilliseconds();
        var identifier = identifiesByIssuer
            ? new SessionIdentifier { Issuer = Issuer, Sub = "ada" }
            : new SessionIdentifier { Id = "ada" };

        Start(new RouterServerOptions
        {
            SessionOf = (request, _) =>
            {
                return ValueTask.FromResult<CallSession?>(new CallSession
                {
                    End = now + (request.Header.CallId == 3 ? 10_000 : 5_000),
                    Identifier = identifier,
                });
            },
        });
        _transport.Open(First);
        foreach (var (callId, procedure) in new[] { (1u, News), (3u, Other) })
        {
            NotifierOf((_, response) =>
            {
                return response.Answer("registered");
            }, procedure);
            Deliver(First, SubscribingOf(callId, procedure: procedure));
            await Settle();
            Assert.Equal([$"first result {callId} registered"], SentSince());
        }

        await AdvanceBy(9_999);
        Assert.Empty(SentSince());
        await AdvanceBy(1);
        Assert.Equal(["first failure 1 SessionRequired", "first failure 3 SessionRequired"], SentSince().Order(StringComparer.Ordinal));
        await AdvanceBy(4_000);
        Assert.Empty(SentSince());
    }


    // spec 13.11
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Gives_a_Bearer_credential_to_verifyAccessToken_and_any_other_to_verify_and_no_payload_to_verify(bool hasAccessVerifier)
    {
        var checkedTokens = new List<string>();
        var expires = _time.GetUtcNow().ToUnixTimeSeconds() + 600;
        Start(new RouterServerOptions
        {
            Credentials = new Credentials
            {
                Audiences = [Audience],
                Verify = (request, _) =>
                {
                    var carried = request.Carried;
                    checkedTokens.Add($"elsewhere {carried}");

                    return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession { Id = "ada" });
                },
                VerifyAccessToken = hasAccessVerifier
                    ? (request, _) =>
                    {
                        var token = request.Token;
                        checkedTokens.Add($"access {token}");

                        return ValueTask.FromResult<JsonElement?>(JsonSerializer.SerializeToElement(new
                        {
                            aud = Audience,
                            exp = expires,
                            iss = Issuer,
                            sub = "ada",
                        }));
                    }
                : null,
            },
        });
        EchoOf((request, response) =>
        {
            return response.Answer(request.Payload);
        });
        _transport.Open(First);

        foreach (var (callId, carried) in new[] { (1u, "bEaReR here"), (3u, "Interop other") })
        {
            var request = Presenting(RequestOf(callId, payload: "body"), Credential.Elsewhere());

            _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(request), carried));
            await Settle();
            Assert.Equal([$"first result {callId} body"], SentSince());
        }
        if (!hasAccessVerifier)
        {
            Deliver(First, AuthenticationOf(5, "in-body"));
            await Settle();
            Assert.Equal(["first failure 5 ServiceUnknown"], SentSince());
        }

        Assert.Equal([hasAccessVerifier ? "access here" : "elsewhere bEaReR here", "elsewhere Interop other"], checkedTokens);
    }


    // spec 13.13.5
    [Theory]
    [InlineData("sid")]
    [InlineData("sub")]
    [InlineData("issuer")]
    public async Task Ends_with_a_connection_s_session_what_was_subscribed_before_it_authenticated_paced_or_in_flight(string by)
    {
        var exp = _time.GetUtcNow().ToUnixTimeSeconds() + 600;
        Start(new RouterServerOptions
        {
            Credentials = new Credentials
            {
                Audiences = [Audience],
                VerifyAccessToken = (_, _) =>
                {
                    return ValueTask.FromResult<JsonElement?>(JsonSerializer.SerializeToElement(new
                    {
                        aud = Audience,
                        exp,
                        iss = Issuer,
                        sid = "one",
                        sub = "ada",
                    }));
                },
            },
        });
        var resolver = NotifierOf(async (request, response) =>
        {
            await response.RegisterNotification();
            if (request.Payload == "hold")
            {
                await _released.Task;
            }

            await response.Answer("ok");
        });
        _transport.Open(First);
        _transport.Open(Second);
        Deliver(First, PacedOf(1));
        Deliver(Second, SubscribingOf(3, "hold"));
        Deliver(Second, SubscribingOf(5));
        await Settle();
        Assert.Equal(["first result 1 ok", "second result 5 ok"], SentSince());
        foreach (var word in new[] { "a", "b", "c" })
        {
            await resolver.Notify(word, new NotifyOptions
            {
                Filter = (subscriber) =>
                {
                    return subscriber.ConnectionHandle == First;
                },
            });
        }
        Assert.Equal(["first notification 1 a"], SentSince());
        await HasPending(0);

        Deliver(First, AuthenticationOf(7, "ada"));
        Deliver(Second, AuthenticationOf(7, "ada"));
        await Settle();
        Assert.Equal(2, _transport.Sent.Count);
        Assert.All(_transport.Sent, (entry) =>
        {
            Assert.IsType<ResultHeader>(entry.Envelope.Header);
            Assert.Equal(7u, entry.Envelope.Header.CallId);
        });
        SentSince();
        await HasPending(2);

        await resolver.Notify("during", new NotifyOptions
        {
            Filter = (subscriber) =>
            {
                return subscriber.ConnectionHandle == Second && Authenticated(subscriber.Session);
            },
        });
        Assert.Equal(["second notification 3 during"], SentSince());
        Deliver(Second, CancelOf(3));
        _released.SetResult();
        await Settle();
        await resolver.Notify("after", new NotifyOptions
        {
            Filter = (subscriber) =>
            {
                return Authenticated(subscriber.Session);
            },
        });
        Assert.Equal(["second notification 5 after"], SentSince());
        Deliver(First, PacedCreditOf(1, 4));
        await Settle();
        Assert.Equal(["first notification 1 b", "first notification 1 c", "first notification 1 after"], SentSince());
        await AdvanceBy(4_000);
        Assert.Empty(SentSince());

        if (by == "issuer")
        {
            await Router.EndSessionsOf(Issuer);
        }
        else
        {
            await Router.EndSession(by == "sid"
                ? new SessionIdentifier { Issuer = Issuer, Sid = "one" }
                : new SessionIdentifier { Issuer = Issuer, Sub = "ada" });
        }
        await Settle();
        Assert.Equal(["first failure 1 SessionRequired", "second failure 5 SessionRequired"], SentSince().Order(StringComparer.Ordinal));
        await resolver.Notify("past end");
        await AdvanceBy(4_000);
        Assert.Empty(SentSince());

        async Task HasPending(int authentications)
        {
            var counts = (await Router.Gauges()).Counts;
            Assert.Equal(authentications, counts["authenticatedSessions"]);
            Assert.Equal(2, counts["queuedNotifications"]);
            Assert.Equal(1, counts["subscriptionsInFlight"]);
            Assert.Equal(1, counts["subscriptionsWaiting"]);
        }

        static bool Authenticated(CallSession? session)
        {
            return session?.Data is JsonElement data && data.GetProperty("sub").GetString() == "ada";
        }
    }


    // spec 9.2
    [Fact]
    public async Task Answers_ACCESS_DENIED_where_a_resolver_gives_SESSION_REQUIRED_to_a_call_that_presented_a_credential()
    {
        Start(new RouterServerOptions
        {
            SessionOf = (request, _) =>
            {
                return ValueTask.FromResult(CallSession.ConnectionSessionOf(request.Header.Credential, (Token, "leg A")));
            },
        });
        var raw = Echo with { ProcedureId = 6, ProcedureName = "raw" };
        var refusal = Failure.OfProtocol(ProtocolCode.SessionRequired, "sign in first");
        EchoOf((_, response) =>
        {
            return response.Fail(refusal);
        });
        Router.RegisterResolver(new RawResolver(raw, (request) =>
        {
            return Router.Respond(RouterAnswer.OfFailure(refusal), new AnswerTarget(request.ConnectionHandle, request.Header));
        }));
        _transport.Open(First);

        Deliver(First, RequestOf(1));
        Deliver(First, Presenting(RequestOf(3), Token));
        Deliver(First, Presenting(RequestOf(5, raw), Token));
        await Settle();

        var sent = _transport.Sent
            .OrderBy((entry) => { return entry.Envelope.Header.CallId; })
            .Select((entry) => { return (entry.Envelope.Header.CallId, entry.Envelope.Failure); });
        var denied = refusal with { Code = (ushort)ProtocolCode.AccessDenied };
        Assert.Equal([(1u, refusal), (3u, denied), (5u, denied)], sent);
    }


    [Fact]
    public async Task Answers_an_admission_s_SESSION_REQUIRED_to_a_call_that_presented_a_credential_ACCESS_DENIED_and_to_one_that_presented_none_SESSION_REQUIRED()
    {
        Start(new RouterServerOptions
        {
            Credentials = new Credentials
            {
                Audiences = [Audience],
                Keys = [new JwtKey { Algorithm = JwtAlgorithm.Hs256, Issuer = Issuer, Jwk = Jwk }],
                Verify = (_, _) =>
                {
                    return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession { Id = "ada" });
                },
            },
            SessionOf = (request, _) =>
            {
                return ValueTask.FromResult(CallSession.ConnectionSessionOf(request.Header.Credential, (Token, "leg A")));
            },
        });
        _transport.Open(First);

        // an admission of the application's own, which refuses every call with SESSION_REQUIRED, its
        // detail its own
        Services.GetRequestResolver(
            Echo,
            new RequestResolverDependencies<string, string>
            {
                Serializer = Text,
                BeforeRequest = new BeforeRequest(
                    (_) =>
                    {
                        return false;
                    },
                    Failure.OfProtocol(ProtocolCode.SessionRequired, "not this one")),
            })((_, response) =>
            {
                return response.Answer("admitted");
            });
        Deliver(First, RequestOf(1));
        Deliver(First, Presenting(RequestOf(3), Token));
        Deliver(First, Presenting(RequestOf(5), Credential.Jwt(Holding())));
        DeliverElsewhere(First, (7, Carried));
        await Settle();

        // each credential held, and its call in a session: the admission's refusal is not the
        // credential's, which its requester keeps
        Assert.Equal(
            ["1 SessionRequired not this one", "3 AccessDenied not this one", "5 AccessDenied not this one", "7 AccessDenied not this one"],
            _transport.Sent
                .Select((entry) =>
                {
                    return $"{entry.Envelope.Header.CallId} {CodeOf(entry.Envelope.Failure!)} {entry.Envelope.Failure!.Detail}";
                })
                .Order(StringComparer.Ordinal));
        Assert.Empty(Reported());
    }

    // spec 9.2 step 6, SEC 1 §3.2.2: a key of ES256 whose x and y name no point of P-256 fails the
    // verifier, the application's fault, as its import throws: its call answered PROCEDURE_FAILED and
    // reported, never SESSION_REQUIRED, which would have its requester withdraw a credential that holds
    [Fact]
    public async Task Answers_a_call_under_an_ES256_key_off_its_curve_PROCEDURE_FAILED_and_reports_it_never_SESSION_REQUIRED()
    {
        var ones = Base64Url.EncodeToString([.. Enumerable.Repeat((byte)1, 32)]);
        var part = (object value) =>
        {
            return Base64Url.EncodeToString(JsonSerializer.SerializeToUtf8Bytes(value));
        };
        var exp = _time.GetUtcNow().ToUnixTimeSeconds() + 3_600;
        var token = $"{part(new Dictionary<string, string> { ["alg"] = "ES256", ["typ"] = "at+jwt" })}.{part(new Dictionary<string, object> { ["aud"] = Audience, ["exp"] = exp, ["iss"] = Issuer, ["sub"] = "grace" })}.{Base64Url.EncodeToString([.. Enumerable.Repeat((byte)1, 64)])}";

        Start(new RouterServerOptions
        {
            Credentials = new Credentials
            {
                Audiences = [Audience],
                Keys = [new JwtKey { Algorithm = JwtAlgorithm.Es256, Issuer = Issuer, Jwk = JsonSerializer.SerializeToElement(new Dictionary<string, string> { ["crv"] = "P-256", ["kty"] = "EC", ["x"] = ones, ["y"] = ones }) }],
            },
        });
        _transport.Open(First);
        Services.GetRequestResolver(Echo, new RequestResolverDependencies<string, string> { Serializer = Text })((_, response) =>
        {
            return response.Answer("ran");
        });
        Deliver(First, Presenting(RequestOf(1), Credential.Jwt(token)));
        await Settle();

        Assert.Equal(["first failure 1 ProcedureFailed"], SentSince());
        Assert.Single(Reported());
    }

    [Fact]
    public void Refuses_as_it_is_built_keys_or_a_key_set_without_an_audience_whatever_its_relay_does_and_a_key_set_given_no_issuer()
    {
        var keys = new Credentials { Keys = [new JwtKey { Algorithm = JwtAlgorithm.Hs256, Issuer = Issuer, Jwk = Jwk }] };
        var ask = (string _, CancellationToken _) =>
        {
            return ValueTask.FromResult<IReadOnlyList<JwtSetKey>>([]);
        };
        var keySet = new Credentials { KeySet = new JwtKeySet { Issuers = ["https://keys.example"], Ask = ask } };

        foreach (var credentials in new[] { keys, keySet })
        {
            // a relay that verifies holds the audiences of its destinations, but a request to the
            // server itself holds its own
            foreach (var relay in new[] { null, new RelayOptions { Verifies = false }, new RelayOptions { Verifies = true } })
            {
                Assert.Throws<ArgumentException>(() =>
                {
                    Start(new RouterServerOptions { Credentials = credentials, Relay = relay });
                });
            }
        }

        Assert.Throws<ArgumentException>(() =>
        {
            Start(new RouterServerOptions { Credentials = new Credentials { Audiences = [Audience], KeySet = new JwtKeySet { Issuers = [], Ask = ask } } });
        });

        // an ELSEWHERE's verifier needs none
        Start(new RouterServerOptions
        {
            Credentials = new Credentials
            {
                Verify = (_, _) =>
                {
                    return ValueTask.FromResult<ElsewhereSession?>(null);
                },
            },
        });
    }

    [Fact]
    public async Task Answers_a_subscribing_call_whose_JWT_s_end_passes_before_its_answer_with_its_RESULT_then_SESSION_REQUIRED_and_its_client_withdraws_nothing()
    {
        var withdrawn = new List<CredentialScheme>();
        var clientEnd = new ClientEnd(_transport);
        var entered = 0;
        var resolved = new TaskCompletionSource();
        var news = new StandingNotification(News);
        var flash = new StandingNotification(Other);

        // its end, E = exp + 60 s, a second past the wall clock as it resolves
        var token = JwtOf(_time.GetUtcNow().ToUnixTimeSeconds() - 59);

        // a resolver entered, on the router's scheduler: once both are, both resolved
        void Enter()
        {
            entered += 1;

            if (entered == 2)
            {
                resolved.SetResult();
            }
        }

        Start(new RouterServerOptions
        {
            Credentials = new Credentials { Audiences = [Audience], Keys = [new JwtKey { Algorithm = JwtAlgorithm.Hs256, Issuer = Issuer, Jwk = Jwk }] },
        });
        _transport.Peer = clientEnd;
        _transport.Open(First);

        // ! news subscribes in flight once released past its end, and answers a turn later; flash's
        // answer alone subscribes it
        NotifierOf(async (_, response) =>
        {
            Enter();
            await _released.Task;
            await response.RegisterNotification();
            await Task.Yield();
            await response.Answer("subscribed");
        });
        NotifierOf(
            async (_, response) =>
            {
                Enter();
                await _released.Task;
                await response.Answer("subscribed");
            },
            Other);

        using var client = new RouterClient(
            clientEnd,
            new RouterClientOptions { Credential = Credential.Jwt(token), ResolverScheduler = _scheduler, Scheduler = _scheduler });

        client.CredentialWithdrawn += withdrawn.Add;

        var subscribing = new[] { news, flash }.Select(async (notification) =>
        {
            await client.RegisterNotification(notification);

            var request = new RouterRequest(notification.Procedure, new ResolvedRequestOptions { Timeout = TimeSpan.FromSeconds(5) }) { Subscribes = notification };

            return TextOf((await client.Request(ReadOnlyMemory<byte>.Empty, request)).Payload);
        }).ToList();

        // both resolved before their end, and wait in their resolvers while the wall clock passes it
        await resolved.Task.WaitAsync(Patience, Cancelled);
        await AdvanceBy(1_000);
        _released.SetResult();
        Assert.Equal(["subscribed", "subscribed"], await Task.WhenAll(subscribing).WaitAsync(Patience, Cancelled));
        await Settle();

        // each call's RESULT goes first, its FAILURE behind it, never a FAILURE on a call still owed
        // its answer
        var sent = SentSince();

        foreach (var callId in new[] { 1, 3 })
        {
            Assert.Equal(
                [$"first result {callId} subscribed", $"first failure {callId} SessionRequired"],
                sent.Where((answer) =>
                {
                    return answer.EndsWith($" {callId} subscribed", StringComparison.Ordinal) || answer.EndsWith($" {callId} SessionRequired", StringComparison.Ordinal);
                }));
        }

        Assert.Equal(4, sent.Count);
        Assert.All(new[] { news, flash }, (notification) =>
        {
            Assert.Equal([(ushort?)ProtocolCode.SessionRequired], notification.Dropped.Select((failure) =>
            {
                return failure?.Code;
            }));
        });
        Assert.Empty(withdrawn);
        Assert.Equal(Credential.Jwt(token), client.Credential);
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Answers_nothing_to_a_call_cancelled_while_it_waits_on_its_key_set_whose_ask_goes_on_for_the_others()
    {
        var answer = new TaskCompletionSource<IReadOnlyList<JwtSetKey>>();
        var counts = new Counts();

        StartAsking((answer, counts));

        Deliver(First, Presenting(RequestOf(1), Credential.Jwt(Holding())));
        Deliver(First, Presenting(RequestOf(3), Credential.Jwt(Holding())));
        await Settle();
        Deliver(First, CancelOf(1));
        await Settle();
        answer.SetResult([new JwtSetKey { Algorithm = JwtAlgorithm.Hs256, Jwk = Jwk }]);
        await Settle();

        Assert.Equal(["first result 3 ada"], SentSince());
        Assert.Equal((1, 1), (counts.Asks, counts.Ran));
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Dispatches_nothing_and_runs_no_resolver_for_a_JWT_call_that_waits_on_its_key_set_as_the_router_is_disposed()
    {
        var answer = new TaskCompletionSource<IReadOnlyList<JwtSetKey>>();
        var counts = new Counts();

        StartAsking((answer, counts));

        Deliver(First, Presenting(RequestOf(1), Credential.Jwt(Holding())));
        await Settle();
        Router.Dispose();
        await Settle();
        answer.SetResult([new JwtSetKey { Algorithm = JwtAlgorithm.Hs256, Jwk = Jwk }]);
        await Settle();

        Assert.Empty(SentSince());
        Assert.Equal((1, 0), (counts.Asks, counts.Ran));
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Answers_a_JWT_call_past_the_calls_its_key_set_lets_wait_for_an_issuer_s_deadline_CAPACITY_EXCEEDED_reporting_nothing_and_its_client_keeps_its_default()
    {
        var answers = new List<TaskCompletionSource<IReadOnlyList<JwtSetKey>>>();
        var withdrawn = new List<CredentialScheme>();
        var clientEnd = new ClientEnd(_transport);
        var exp = _time.GetUtcNow().ToUnixTimeSeconds() + 3_600;

        // a key set that answers each ask as the test settles it, and lets one call wait for its
        // issuer's deadline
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
        });
        _transport.Open(First);
        EchoOf((request, response) =>
        {
            return response.Answer(request.Session?.Identifier?.Sub ?? "none");
        });
        _transport.Peer = clientEnd;

        // the client's default names a kid the key set's first answer does not
        var credential = Credential.Jwt(JwtOf(exp, "second"));
        var echo = new RouterRequest(Echo, new ResolvedRequestOptions { Timeout = TimeSpan.FromMinutes(2) });

        using var client = new RouterClient(clientEnd, new RouterClientOptions { Credential = credential, ResolverScheduler = _scheduler, Scheduler = _scheduler });

        client.CredentialWithdrawn += withdrawn.Add;

        // the key set's keys held, by a call presenting a kid its answer names
        var holding = client.Request(
            BytesOf("held"),
            new RouterRequest(Echo, new ResolvedRequestOptions { Timeout = TimeSpan.FromSeconds(5), Credential = Credential.Jwt(JwtOf(exp)) }));

        await Settle();
        answers[0].SetResult([new JwtSetKey { Algorithm = JwtAlgorithm.Hs256, Jwk = Jwk }]);
        Assert.Equal("ada", TextOf((await holding.WaitAsync(Patience, Cancelled)).Payload));

        // within the minute, one waits for the deadline, the other is past the bound
        var waiting = client.Request(BytesOf("first"), echo);

        await Settle();

        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return client.Request(BytesOf("second"), echo).WaitAsync(Patience, Cancelled);
        });

        // nothing failed, and nothing is withdrawn
        Assert.Equal(((ushort)ProtocolCode.CapacityExceeded, FailureScope.Protocol), (refused.Code, refused.Scope));
        Assert.Empty(withdrawn);
        Assert.Equal(credential, client.Credential);
        Assert.Single(answers);

        // at the deadline, the ask then names its kid
        _time.Advance(TimeSpan.FromMinutes(1));
        await Settle();
        Assert.Equal(2, answers.Count);
        answers[1].SetResult([new JwtSetKey { Algorithm = JwtAlgorithm.Hs256, Jwk = Jwk }, new JwtSetKey { Algorithm = JwtAlgorithm.Hs256, Jwk = JwkOf("second") }]);
        Assert.Equal("ada", TextOf((await waiting.WaitAsync(Patience, Cancelled)).Payload));
        Assert.Empty(withdrawn);
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Answers_SESSION_REQUIRED_from_the_admission_of_a_resolver_registered_on_it_ACCESS_DENIED_to_a_call_that_presented_a_JWT_that_holds_whose_client_keeps_its_default_and_SESSION_REQUIRED_to_one_that_presented_none()
    {
        var withdrawn = new List<CredentialScheme>();
        var clientEnd = new ClientEnd(_transport);
        var credential = Credential.Jwt(Holding());

        Start(new RouterServerOptions
        {
            Credentials = new Credentials { Audiences = [Audience], Keys = [new JwtKey { Algorithm = JwtAlgorithm.Hs256, Issuer = Issuer, Jwk = Jwk }] },
        });
        _transport.Open(First);

        // ! no service manager between: the router asks the resolver's admission itself
        Router.RegisterResolver(
            new RawResolver(Echo, (_) =>
            {
                return Task.CompletedTask;
            })
            {
                Refusal = Failure.OfProtocol(ProtocolCode.SessionRequired, "short of its scope"),
            });
        Deliver(First, RequestOf(1));
        await Settle();
        Assert.Equal("short of its scope", _transport.Sent.Single().Envelope.Failure!.Detail);
        Assert.Equal(["first failure 1 SessionRequired"], SentSince());

        _transport.Peer = clientEnd;

        using var client = new RouterClient(clientEnd, new RouterClientOptions { Credential = credential, ResolverScheduler = _scheduler, Scheduler = _scheduler });

        client.CredentialWithdrawn += withdrawn.Add;

        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return client.Request(BytesOf("hi"), new RouterRequest(Echo, new ResolvedRequestOptions { Timeout = TimeSpan.FromSeconds(5) }))
                .WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(((ushort)ProtocolCode.AccessDenied, "short of its scope"), (refused.Code, refused.Detail));
        Assert.Empty(withdrawn);
        Assert.Equal(credential, client.Credential);
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Ends_every_session_of_an_issuer_by_that_issuer_on_every_connection_sid_and_sub_alike_and_never_an_elsewheres()
    {
        const string OtherIssuer = "https://other.example";

        Start(new RouterServerOptions
        {
            Credentials = new Credentials
            {
                Audiences = [Audience],
                Keys =
                [
                    new JwtKey { Algorithm = JwtAlgorithm.Hs256, Issuer = Issuer, Jwk = Jwk },
                    new JwtKey { Algorithm = JwtAlgorithm.Hs256, Issuer = OtherIssuer, Jwk = Jwk },
                ],
                Verify = (request, _) =>
                {
                    var carried = request.Carried;
                    return ValueTask.FromResult<ElsewhereSession?>(new ElsewhereSession { Id = carried });
                },
            },
        });
        _transport.Open(First);
        _transport.Open(Second);
        NotifierOf(async (_, response) =>
        {
            await response.RegisterNotification();
            await response.Answer("ok");
        });

        // the issuer's by its sid and by its sub, on two connections; another issuer's; an
        // ELSEWHERE's whose id is the issuer's very string
        Deliver(First, Presenting(SubscribingOf(1), Credential.Jwt(JwtOf(("sid", "s-1")))));
        Deliver(First, Presenting(SubscribingOf(3), Credential.Jwt(JwtOf(("sub", "ada")))));
        Deliver(First, Presenting(SubscribingOf(5), Credential.Jwt(JwtOf(("sub", "ada"), OtherIssuer))));
        SubscribeElsewhere(First, (7, Issuer));
        Deliver(Second, Presenting(SubscribingOf(1), Credential.Jwt(JwtOf(("sub", "bob")))));
        await Settle();
        Assert.Equal(5, SentSince().Count);

        // an issuer none names, another case of its string among them, ends nothing
        await Router.EndSessionsOf("https://none.example").WaitAsync(Patience, Cancelled);
        await Router.EndSessionsOf(Issuer.ToUpperInvariant()).WaitAsync(Patience, Cancelled);
        await Settle();
        Assert.Empty(SentSince());

        await Router.EndSessionsOf(Issuer).WaitAsync(Patience, Cancelled);
        await Settle();
        Assert.Equal(
            ["first failure 1 SessionRequired", "first failure 3 SessionRequired", "second failure 1 SessionRequired"],
            SentSince().Order(StringComparer.Ordinal));
        Assert.Equal(["first 5", "first 7"], await SubscribedTo(News));

        // again: nothing
        await Router.EndSessionsOf(Issuer).WaitAsync(Patience, Cancelled);
        await Settle();
        Assert.Empty(SentSince());

        // ending refuses no credential: one that still holds opens its session anew
        Deliver(First, Presenting(SubscribingOf(9), Credential.Jwt(JwtOf(("sid", "s-1")))));
        await Settle();
        Assert.Equal(["first result 9 ok"], SentSince());
        Assert.Equal(["first 5", "first 7", "first 9"], await SubscribedTo(News));
        Assert.Empty(Reported());
    }

    [Fact]
    public async Task Refuses_endSessionsOf_an_issuer_that_is_no_string_ending_nothing()
    {
        Start(new RouterServerOptions
        {
            Credentials = new Credentials { Audiences = [Audience], Keys = [new JwtKey { Algorithm = JwtAlgorithm.Hs256, Issuer = Issuer, Jwk = Jwk }] },
        });
        _transport.Open(First);
        NotifierOf(async (_, response) =>
        {
            await response.RegisterNotification();
            await response.Answer("ok");
        });
        Deliver(First, Presenting(SubscribingOf(1), Credential.Jwt(JwtOf(("sub", "ada")))));
        await Settle();
        Assert.Equal(["first result 1 ok"], SentSince());

        // ! thrown as it is called, as EndSession's null is: the type takes no other that is no string
        Assert.Throws<ArgumentNullException>(() =>
        {
            _ = Router.EndSessionsOf(null!);
        });
        await Settle();
        Assert.Empty(SentSince());
        Assert.Equal(["first 1"], await SubscribedTo(News));
        Assert.Empty(Reported());
    }

    // the test's clock, its wall reading set back by what the test gives it; its timers the test's
    private sealed class SetBack(FakeTimeProvider time) : TimeProvider
    {
        public TimeSpan By { get; set; }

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
            return time.GetUtcNow() + By;
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            return time.CreateTimer(callback, state, dueTime, period);
        }
    }

    // what a key set and a resolver were asked
    private sealed class Counts
    {
        public int Asks { get; set; }

        public int Ran { get; set; }
    }

    // a router whose echo answers, whose news subscribes as it answers, and whose other answers once
    // released, subscribed at once, or by its answer alone when late. Its key set and its verifier
    // answer as the test settles them, and a request that names destination 7 is answered by the
    // second connection, which verifies Destination. A session is read as its data's name and its end,
    // in minutes past the start
    private sealed class Reading : IDisposable
    {
        private const string LateKid = "late";

        private readonly long _start;
        private readonly FakeTimeProvider _time = new();
        private readonly SerialScheduler _scheduler = new();
        private readonly ScriptedTransport _transport = new();
        private readonly TaskCompletionSource<IReadOnlyList<JwtSetKey>> _keys = new();
        private readonly Dictionary<string, TaskCompletionSource<ElsewhereSession?>> _settling = [];
        private readonly Dictionary<uint, TaskCompletionSource> _answers = [];
        private readonly TaskCompletionSource _entered = new();
        private readonly TaskCompletionSource _released = new();

        public Reading(bool isLate = false)
        {
            _start = _time.GetUtcNow().ToUnixTimeMilliseconds();
            _transport.Clock = _time;
            _transport.Later = _scheduler.Post;
            Router = new RouterServer(_transport, new RouterServerOptions
            {
                Credentials = new Credentials
                {
                    Audiences = [Audience],
                    Keys = [new JwtKey { Algorithm = JwtAlgorithm.Hs256, Issuer = Issuer, Jwk = Jwk }],
                    KeySet = new JwtKeySet
                    {
                        Issuers = [Issuer],
                        Ask = (_, _) =>
                        {
                            return new ValueTask<IReadOnlyList<JwtSetKey>>(_keys.Task);
                        },
                    },
                    Verify = (request, _) =>
                    {
                        var carried = request.Carried;
                        return new ValueTask<ElsewhereSession?>(SettlingOf(carried).Task);
                    },
                },
                Relay = new RelayOptions
                {
                    BeforeRoute = new BeforeRequest((request) =>
                    {
                        Routed.Add(ReadOf(request.Session));

                        return true;
                    }),
                    Verifies = true,
                },
                ResolverScheduler = _scheduler,
                Scheduler = _scheduler,
            });
            Router.Error += (reason, _) =>
            {
                Errors.Add(reason);
            };
            _transport.OnSend = (connectionHandle, envelope) =>
            {
                if (envelope.Header is ResultHeader or FailureHeader)
                {
                    AnswerOf(envelope.Header.CallId).TrySetResult();
                }
                else if (connectionHandle == Second && envelope.Header is RequestHeader)
                {
                    _scheduler.Post(() =>
                    {
                        _transport.Deliver(Second, EnvelopeCodec.WriteEnvelope(ResultOf(envelope.Header.CallId)));
                    });
                }
            };

            var services = new ServiceManager(Router);
            var dependencies = new NotificationResolverDependencies<string, string, string> { Serializer = Text };

            services.GetRequestResolver(Echo, new RequestResolverDependencies<string, string> { Serializer = Text })((_, response) =>
            {
                return response.Answer("echoed");
            });
            services.GetNotificationResolver(News, dependencies)((_, response) =>
            {
                return response.Answer("subscribed");
            });
            services.GetNotificationResolver(Other, dependencies)(async (_, response) =>
            {
                if (!isLate)
                {
                    await response.RegisterNotification();
                }

                _entered.SetResult();
                await _released.Task;
                await response.Answer("subscribed");
            });
            _transport.Open(First);
            _transport.Open(Second);
            Router.RegisterDestination(new ConnectionTarget(Second), new DestinationOptions { Audience = Destination, DestinationId = 7 });
        }

        public RouterServer Router { get; }

        public List<Exception> Errors { get; } = [];

        // what the relay's admission read of each session it was asked of
        public List<string> Routed { get; } = [];

        // settled once the call to other runs
        public Task Entered
        {
            get
            {
                return _entered.Task;
            }
        }

        // an end `minutes` past the start
        public long EndOf(int minutes)
        {
            return _start + (minutes * Minute);
        }

        // a JWT of grace's named `name`, whose session ends `minutes` past the start
        public Credential JwtOf(string name, int minutes, Dictionary<string, object>? claims = null)
        {
            return SignedJwtOf((name, minutes, "first"), claims);
        }

        // a request presenting a JWT, on the first connection
        public void Present(Envelope request, Credential credential)
        {
            _transport.Deliver(First, EnvelopeCodec.WriteEnvelope(Presenting(request, credential)));
        }

        // a request presenting ELSEWHERE, on the first connection, with what its transport carried
        public void Carry(Envelope request, string carried)
        {
            _transport.Carrying(First, (EnvelopeCodec.WriteEnvelope(Presenting(request, Credential.Elsewhere())), carried));
        }

        // settles the verifier with ada's session, its data what was carried, its end `minutes` past
        // the start, none for none
        public Task Verify(string carried, int? minutes)
        {
            SettlingOf(carried).SetResult(new ElsewhereSession { Id = "ada", Data = carried, End = minutes is { } given ? EndOf(given) : null });

            return Settle();
        }

        // lets the call to other answer
        public void Release()
        {
            _released.SetResult();
        }

        // settles once a call was answered, and what its answer does was done
        public async Task Answered(uint callId)
        {
            await AnswerOf(callId).Task.WaitAsync(Patience, Cancelled);
            await Settle();
        }

        public async Task AdvanceBy(long milliseconds)
        {
            _time.Advance(TimeSpan.FromMilliseconds(milliseconds));
            await Settle();
        }

        // a session of a JWT of 60 minutes, kept, then two tokens presented one after the other, the
        // second settling first when `isReversed`: a key the key set has yet to give holds the slower
        public async Task RenewInFlight(((string Name, int Minutes) First, (string Name, int Minutes) Second) presented, bool isReversed)
        {
            var (first, second) = presented;
            var (quick, slow) = isReversed ? (5u, 3u) : (3u, 5u);

            Present(SubscribingOf(1), JwtOf("kept", 60));
            await Answered(1);
            Present(RequestOf(3), SignedJwtOf((first.Name, first.Minutes, isReversed ? LateKid : "first")));
            Present(RequestOf(5), SignedJwtOf((second.Name, second.Minutes, isReversed ? "first" : LateKid)));
            await Answered(quick);
            Assert.False(AnswerOf(slow).Task.IsCompleted);
            _keys.SetResult([new JwtSetKey { Algorithm = JwtAlgorithm.Hs256, Jwk = JwkOf(LateKid) }]);
            await Answered(slow);
        }

        // what a filter reads of each subscription to `procedure`
        public async Task<List<CallSession?>> SessionsRead(Procedure procedure)
        {
            var seen = new List<CallSession?>();

            await Router.Notify(BytesOf(Probe), new NotifyRequest
            {
                Procedure = procedure.Address,
                Filter = (subscriber) =>
                {
                    seen.Add(subscriber.Session);

                    return false;
                },
            }).WaitAsync(Patience, Cancelled);

            return seen;
        }

        public async Task<List<string>> Reads(Procedure procedure)
        {
            return [.. (await SessionsRead(procedure)).Select(ReadOf)];
        }

        // what was sent, in order: the connection, the kind, the call id, and a failure's code or a
        // payload's text
        public List<string> Sent()
        {
            return [.. _transport.Sent.Select((entry) =>
            {
                var (connectionHandle, envelope) = entry;
                var said = envelope.Failure is { } failure ? CodeOf(failure) : TextOf(envelope.Payload);

                return $"{NameOf(connectionHandle)} {envelope.Kind.ToString().ToLowerInvariant()} {envelope.Header.CallId} {said}";
            })];
        }

        public List<string> Failed()
        {
            return [.. Sent().Where((sent) =>
            {
                return sent.StartsWith("first failure", StringComparison.Ordinal);
            })];
        }

        // the connection each envelope went to, in order
        public List<string> ConnectionsSent()
        {
            return [.. _transport.Sent.Select((entry) =>
            {
                return entry.ConnectionHandle;
            })];
        }

        public void Dispose()
        {
            Router.Dispose();
        }

        // a JWT of grace's under the key a kid names. ! A session ends 60 s past its token's exp
        private Credential SignedJwtOf((string Name, int Minutes, string Kid) token, Dictionary<string, object>? claims = null)
        {
            var claimed = new Dictionary<string, object>
            {
                ["aud"] = Audience,
                ["exp"] = (EndOf(token.Minutes) / 1_000) - 60,
                ["iss"] = Issuer,
                ["name"] = token.Name,
                ["sub"] = "grace",
            };

            foreach (var (claim, value) in claims ?? [])
            {
                claimed[claim] = value;
            }

            return Credential.Jwt(SignedOf(claimed, token.Kid));
        }

        private string ReadOf(CallSession? session)
        {
            if (session is null)
            {
                return "no session";
            }

            var name = session.Data switch
            {
                JsonElement claims => claims.GetProperty("name").GetString(),
                string carried => carried,
                _ => "no data",
            };
            var minutes = session.End is { } end ? ((end - _start) / Minute).ToString(CultureInfo.InvariantCulture) : "none";

            return $"{name} until {minutes}";
        }

        private TaskCompletionSource<ElsewhereSession?> SettlingOf(string carried)
        {
            lock (_settling)
            {
                if (!_settling.TryGetValue(carried, out var settling))
                {
                    settling = new TaskCompletionSource<ElsewhereSession?>();
                    _settling[carried] = settling;
                }

                return settling;
            }
        }

        private TaskCompletionSource AnswerOf(uint callId)
        {
            lock (_answers)
            {
                if (!_answers.TryGetValue(callId, out var answer))
                {
                    answer = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    _answers[callId] = answer;
                }

                return answer;
            }
        }

        private async Task Settle()
        {
            for (var round = 0; round < 3; round += 1)
            {
                await _scheduler.WhenIdle().WaitAsync(Patience, Cancelled);
            }
        }
    }
}
