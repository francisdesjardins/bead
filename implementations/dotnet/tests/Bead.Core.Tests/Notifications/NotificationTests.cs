using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Bead.Interop;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>
/// A client's notifications — <see cref="ServiceManager.GetNotification{TRequest, TResponse, TNotification}"/>
/// and the client router's half — against a server of the interop service, linked in memory, both
/// on one scheduler a test waits on.
/// </summary>
public sealed class NotificationTests : IDisposable
{
    // constants

    private const string Handle = "type=WS;ip=127.0.0.1;port=50001;ordinal=1";

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private static readonly Func<JsonElement, Task> Unheard = (_) =>
    {
        return Task.CompletedTask;
    };

    private readonly SerialScheduler _scheduler = new();
    // the client's clock moves only as a test moves it: a call id it reserves stays reserved
    private readonly ClientEnd _clientEnd = new() { Clock = new FakeTimeProvider() };
    private readonly ServerEnd _serverEnd = new();
    private readonly RouterClient _client;
    private readonly Server<string> _server;
    private readonly ServiceManager _services;
    // written on the router's scheduler, read on the test's thread
    private readonly ConcurrentQueue<IEnvelopeHeader> _sent = new();
    private readonly ConcurrentQueue<Exception> _errors = new();

    public NotificationTests()
    {
        _clientEnd.Peer = _serverEnd;
        _serverEnd.Peer = _clientEnd;
        _client = new RouterClient(_clientEnd, new RouterClientOptions { ResolverScheduler = _scheduler, Scheduler = _scheduler });
        _server = new Server<string>(
            _serverEnd,
            new ServerOptions { Pacing = new PacingLimits { MaximumQueuedNotifications = 2 }, ResolverScheduler = _scheduler, Scheduler = _scheduler });
        _services = new ServiceManager(_client);
        InteropHandlers.Offer(_server);
        _serverEnd.Open();
        _client.Debug += (direction, envelope) =>
        {
            if (direction == DebugDirection.Tx)
            {
                _sent.Enqueue(envelope.Header);
            }
        };
        _client.Error += _errors.Enqueue;
    }

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    private static JsonElement JsonOf(string text)
    {
        using var document = JsonDocument.Parse(text);

        return document.RootElement.Clone();
    }

    private INotification<JsonElement, JsonElement> TicksOf(int? window = null, Func<uint, JsonElement, Task>? unsubscribe = null)
    {
        return _services.GetNotification(
            InteropProcedures.Ticks.Procedure,
            new NotificationDependencies<JsonElement, JsonElement, JsonElement>
            {
                Serializer = new JsonNotifications(),
                Unsubscribe = unsubscribe,
                Window = window,
            });
    }

    // a manager gives one notification per procedure, whatever its window: each window asks a
    // manager of its own
    private INotification<JsonElement, JsonElement> TicksOfOwnManager(int? window)
    {
        return new ServiceManager(_client).GetNotification(
            InteropProcedures.Ticks.Procedure,
            new NotificationDependencies<JsonElement, JsonElement, JsonElement> { Serializer = new JsonNotifications(), Window = window });
    }

    // the notification asked for by a copy of its message, typed by what `reading` gives, its
    // subscription at a window or none
    private INotification<T, T> CopyOf<T>(MessageCopy<T> reading, int? window = null)
    {
        return _services.GetNotification(
            InteropProcedures.Ticks.Procedure,
            new NotificationDependencies<T, T, T>
            {
                Serializer = new NotificationCodecs<T, T, T> { Notification = reading, Request = reading, Result = reading },
                Unsubscribe = reading.Unsubscribe,
                Window = window,
            });
    }

    // the notification asked for by a serializer, as an application gives the service manager one
    private INotification<JsonElement, JsonElement> WrittenBy(INotificationSerializerClient<JsonElement, JsonElement, JsonElement> serializer)
    {
        return _services.GetNotification(
            InteropProcedures.Ticks.Procedure,
            new NotificationDependencies<JsonElement, JsonElement, JsonElement> { Serializer = serializer });
    }

    private static MessageCopy<JsonElement> FirstCopy(string message = "test.Tick")
    {
        return new MessageCopy<JsonElement>(message, ((value) => { return value; }, (value) => { return value; }));
    }

    private static MessageCopy<Copied> SecondCopy(string message = "test.Tick")
    {
        return new MessageCopy<Copied>(message, ((value) => { return new Copied(value); }, (copied) => { return copied.Value; }));
    }

    private int Subscriptions()
    {
        return _sent.Count((header) =>
        {
            return header is RequestHeader { OpensSubscription: true };
        });
    }

    // the call id of the one request that subscribed
    private uint SubscribedCallId
    {
        get
        {
            return ((RequestHeader)_sent.Single((header) =>
            {
                return header is RequestHeader { OpensSubscription: true };
            })).CallId;
        }
    }

    private static Func<JsonElement, Task> HeardBy(List<string> heard, string name)
    {
        return (value) =>
        {
            heard.Add($"{name} {value.GetInt32()}");

            return Task.CompletedTask;
        };
    }

    private async Task Tick(int value)
    {
        await _services.GetRequest(
            InteropProcedures.Tick.Procedure,
            new RequestDependencies<JsonElement, JsonElement> { Serializer = new JsonPayloads() })(JsonOf($"{{\"value\":{value}}}"))
            .WaitAsync(Patience, Cancelled);
        await Settle();
    }

    private async Task Settle()
    {
        for (var round = 0; round < 3; round += 1)
        {
            await _scheduler.WhenIdle();
        }
    }

    // what goes on off the scheduler — a registration's request, from the thread pool — settles when
    // it does: waited for, as long as a test is patient
    private async Task SettleUntil(Func<bool> isDone)
    {
        var deadline = DateTime.UtcNow + Patience;

        while (!isDone())
        {
            if (DateTime.UtcNow > deadline)
            {
                throw new TimeoutException("what the test waited for never came");
            }

            await Task.Delay(5, Cancelled);
            await Settle();
        }
    }

    // definition

    public void Dispose()
    {
        _serverEnd.Closed();
        _clientEnd.CloseConnection();
        _server.DisposeAsync().AsTask().GetAwaiter().GetResult();
        _client.Dispose();
    }

    [Fact]
    public async Task A_callback_registered_hears_each_notification_and_two_share_one_request()
    {
        var ticks = TicksOf();
        var heard = new List<int>();
        var also = new List<int>();

        await using var first = await ticks.Register(JsonOf("null"), (value) =>
        {
            heard.Add(value.GetInt32());

            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);
        await using var second = await ticks.Register(JsonOf("null"), (value) =>
        {
            also.Add(value.GetInt32());

            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);

        await Tick(1);
        await Tick(2);

        Assert.Equal([1, 2], heard);
        Assert.Equal([1, 2], also);
        Assert.Single(_sent, (header) =>
        {
            return header is RequestHeader { OpensSubscription: true };
        });
    }

    [Fact]
    public async Task A_paced_subscription_credits_the_next_once_the_callback_settled()
    {
        var ticks = TicksOf(window: 1);
        var heard = new List<int>();
        var holding = new TaskCompletionSource();

        await using var registration = await ticks.Register(JsonOf("null"), (value) =>
        {
            heard.Add(value.GetInt32());

            return heard.Count == 1 ? holding.Task : Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);

        Assert.Single(_sent, (header) =>
        {
            return header is RequestHeader { OpensSubscription: true, Paced: true };
        });
        await Tick(1);
        await Tick(2);

        // the first callback holds: the second notification waits at the server, uncredited
        Assert.Equal([1], heard);
        Assert.DoesNotContain(_sent, (header) =>
        {
            return header is CreditHeader;
        });
        holding.SetResult();
        await Settle();
        Assert.Equal([1, 2], heard);
        Assert.Contains(_sent, (header) =>
        {
            return header is CreditHeader { CreditEnd: 2, Paced: true };
        });
    }

    [Fact]
    public async Task The_last_registration_taken_away_cancels_the_subscription_and_a_late_notification_is_dropped_in_silence()
    {
        var ticks = TicksOf();
        var heard = new List<int>();
        var registration = await ticks.Register(JsonOf("null"), (value) =>
        {
            heard.Add(value.GetInt32());

            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);
        var callId = ((RequestHeader)_sent.Single((header) =>
        {
            return header is RequestHeader { OpensSubscription: true };
        })).CallId;

        await registration.Unregister().WaitAsync(Patience, Cancelled);
        await Settle();
        Assert.Contains(_sent, (header) =>
        {
            return header is CancelHeader cancel && cancel.CallId == callId;
        });

        // on a call id reserved, what was on its way is dropped in silence
        _clientEnd.Deliver(EnvelopeCodec.WriteEnvelope(new Envelope { Header = new NotificationHeader { CallId = callId }, Payload = "9"u8.ToArray() }));
        await Tick(1);
        Assert.Empty(heard);
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task A_subscription_the_server_ends_is_dropped_and_told_with_its_failure()
    {
        var ticks = TicksOf(window: 1);
        var dropped = new List<Failure?>();
        var holding = new TaskCompletionSource();

        _services.Dropped += (_, failure) =>
        {
            dropped.Add(failure);
        };

        await using var registration = await ticks.Register(JsonOf("null"), (_) =>
        {
            return holding.Task;
        }).WaitAsync(Patience, Cancelled);

        // one sent and held, two queued, the fourth past the server's bound of two
        for (var value = 1; value <= 4; value += 1)
        {
            await Tick(value);
        }

        Assert.Equal((ushort)ProtocolCode.CapacityExceeded, Assert.Single(dropped)?.Code);
        Assert.False(_client.HasNotification(ticks));
        holding.SetResult();
        await Settle();
        Assert.Empty(_errors);

        // dropped, it asks anew: the next registration subscribes again
        await using var again = await ticks.Register(JsonOf("null"), (_) =>
        {
            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);

        Assert.Equal(2, _sent.Count((header) =>
        {
            return header is RequestHeader { OpensSubscription: true };
        }));
        Assert.True(_client.HasNotification(ticks));
    }

    [Fact]
    public async Task A_connection_that_closes_drops_its_notifications()
    {
        var ticks = TicksOf();
        var dropped = new List<Failure?>();

        _services.Dropped += (_, failure) =>
        {
            dropped.Add(failure);
        };

        await using var registration = await ticks.Register(JsonOf("null"), (_) =>
        {
            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);

        _clientEnd.CloseConnection();
        await Settle();

        Assert.Equal([null], dropped);
        Assert.False(_client.HasNotification(ticks));
    }

    [Fact]
    public async Task Is_held_by_the_router_before_its_one_request_goes_out_however_many_register_at_once()
    {
        var ticks = TicksOf();
        var heard = new List<string>();

        await Task.WhenAll(ticks.Register(JsonOf("null"), HeardBy(heard, "a")), ticks.Register(JsonOf("null"), HeardBy(heard, "b")))
            .WaitAsync(Patience, Cancelled);
        await Tick(1);

        Assert.True(_client.HasNotification(ticks));
        Assert.Single(_sent, (header) =>
        {
            return header is RequestHeader { OpensSubscription: true };
        });
        Assert.Equal(["a 1", "b 1"], heard);
    }

    [Fact]
    public async Task The_last_callback_out_unsubscribes_then_unregisters_the_notification_with_no_cancel_once_acknowledged()
    {
        var unsubscribed = new List<(uint CallId, string Response)>();
        var ticks = TicksOf(unsubscribe: (callId, response) =>
        {
            unsubscribed.Add((callId, response.GetRawText()));

            return Task.CompletedTask;
        });
        var first = await ticks.Register(JsonOf("null"), Unheard).WaitAsync(Patience, Cancelled);
        var second = await ticks.Register(JsonOf("null"), Unheard).WaitAsync(Patience, Cancelled);

        await first.Unregister().WaitAsync(Patience, Cancelled);

        Assert.True(_client.HasNotification(ticks));

        await second.Unregister().WaitAsync(Patience, Cancelled);
        await second.Unregister().WaitAsync(Patience, Cancelled);
        await Settle();

        Assert.Equal([(SubscribedCallId, "null")], unsubscribed);
        Assert.DoesNotContain(_sent, (header) =>
        {
            return header is CancelHeader;
        });
        Assert.False(_client.HasNotification(ticks));
    }

    [Theory]
    [InlineData("at once")]
    [InlineData("later")]
    public async Task An_unsubscribe_that_throws_as_it_is_called_or_later_fails_the_leave_alone_and_the_next_registration_asks_anew(string told)
    {
        var one = FirstCopy();
        var first = CopyOf(one);

        one.Unsubscribe = (_, _) =>
        {
            return told == "at once" ? throw new TimeoutException(told) : Later();
        };

        var registered = await CopyOf(one).Register(JsonOf("null"), Unheard).WaitAsync(Patience, Cancelled);
        var joined = await first.Register(JsonOf("null"), Unheard).WaitAsync(Patience, Cancelled);

        await registered.Unregister().WaitAsync(Patience, Cancelled);

        // the last out is another ask's: it is told what the one that subscribed met
        var refused = await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return joined.Unregister().WaitAsync(Patience, Cancelled);
        });

        Assert.Equal(told, refused.Message);
        Assert.False(_client.HasNotification(first));
        await SettleUntil(() =>
        {
            return _sent.Any((header) =>
            {
                return header is CancelHeader cancel && cancel.CallId == SubscribedCallId;
            });
        });

        await using var again = await first.Register(JsonOf("null"), Unheard).WaitAsync(Patience, Cancelled);

        Assert.Equal(2, Subscriptions());

        async Task Later()
        {
            await Task.Yield();

            throw new TimeoutException(told);
        }
    }

    // a registration of a notification held completes at once here, so the registration under way
    // is the one whose request is in flight: the server subscribes, then holds its answer
    [Fact]
    public async Task A_drop_silences_the_callbacks_tells_the_manager_and_fails_a_registration_under_way()
    {
        var ticks = TicksOf();
        var heard = new List<string>();
        var dropped = new ConcurrentQueue<Failure?>();

        _services.Dropped += (_, failure) =>
        {
            dropped.Enqueue(failure);
        };

        var registering = ticks.Register(JsonOf("{\"hold\":1}"), HeardBy(heard, "held"));

        await SettleUntil(() =>
        {
            return _sent.Any((header) =>
            {
                return header is RequestHeader { OpensSubscription: true };
            });
        });

        var callId = SubscribedCallId;

        _clientEnd.CloseConnection();
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return registering.WaitAsync(Patience, Cancelled);
        });

        // on its call id, what comes finds no subscription, and no callback
        _clientEnd.Deliver(EnvelopeCodec.WriteEnvelope(new Envelope { Header = new NotificationHeader { CallId = callId }, Payload = "1"u8.ToArray() }));
        // ! the manager is told of the drop on the connection's close, and the client of the
        // notification no subscription holds, each of which may come after the registration's
        // failure: wait for both, not for the settling alone
        await SettleUntil(() =>
        {
            return !dropped.IsEmpty && !_errors.IsEmpty;
        });

        Assert.Equal([null], dropped);
        Assert.Empty(heard);
        Assert.False(_client.HasNotification(ticks));
        Assert.Equal((ushort)ProtocolCode.SubscriptionUnknown, Assert.IsType<FailureException>(Assert.Single(_errors)).Code);
    }

    // this side gives back the faults alone, the TypeScript side every callback's settlement
    [Fact]
    public async Task A_trigger_settles_as_every_callback_did_the_tasks_they_returned_too()
    {
        var ticks = TicksOf();
        var fetched = new TaskCompletionSource();
        var failure = new IOException("fetch failed");

        await using var synchronous = await ticks.Register(JsonOf("null"), Unheard).WaitAsync(Patience, Cancelled);
        await using var fetching = await ticks.Register(JsonOf("null"), (_) =>
        {
            return fetched.Task;
        }).WaitAsync(Patience, Cancelled);
        await using var failing = await ticks.Register(JsonOf("null"), (_) =>
        {
            return Task.FromException(failure);
        }).WaitAsync(Patience, Cancelled);

        var settling = ticks.Trigger("1"u8.ToArray());

        Assert.False(settling.IsCompleted);

        fetched.SetResult();

        Assert.Same(failure, Assert.Single(await settling.WaitAsync(Patience, Cancelled)));
    }

    // spec 9.0 and 11.11
    [Fact]
    public async Task Calls_each_callback_of_a_notification_though_one_throws_waits_for_them_all_and_reports_each_fault_once()
    {
        var ticks = TicksOf(window: 1);
        var holding = new TaskCompletionSource();
        var late = new IOException("a callback that fails later");
        var thrown = new InvalidOperationException("a callback that throws at once");
        var heard = new List<int>();

        int Credits()
        {
            return _sent.Count((header) =>
            {
                return header is CreditHeader;
            });
        }

        await using var first = await ticks.Register(JsonOf("null"), (_) =>
        {
            return holding.Task;
        }).WaitAsync(Patience, Cancelled);
        await using var second = await ticks.Register(JsonOf("null"), (_) =>
        {
            throw thrown;
        }).WaitAsync(Patience, Cancelled);
        await using var third = await ticks.Register(JsonOf("null"), async (value) =>
        {
            await Task.Yield();
            heard.Add(value.GetInt32());
        }).WaitAsync(Patience, Cancelled);

        await Tick(1);

        // the first still holds: the others did their work, and the notification is not done
        Assert.Equal([1], heard);
        Assert.Equal<Exception>([thrown], _errors);
        Assert.Equal(0, Credits());

        holding.SetException(late);
        await SettleUntil(() =>
        {
            return Credits() > 0;
        });
        await Settle();
        Assert.Equal<Exception>([thrown, late], _errors);
        Assert.Equal(1, Credits());
        Assert.Equal([1], heard);
    }

    [Fact]
    public void Carries_its_window_and_refuses_one_that_is_not_a_whole_number_above_0()
    {
        int[] refused = [0, -1];

        Assert.Equal(3, TicksOfOwnManager(3).Window);
        Assert.Null(TicksOfOwnManager(null).Window);

        foreach (var window in refused)
        {
            var exception = Assert.Throws<ArgumentException>(() =>
            {
                return TicksOfOwnManager(window);
            });

            Assert.StartsWith($"a window is a whole number above 0, not {window}", exception.Message, StringComparison.Ordinal);
            Assert.Equal("dependencies", exception.ParamName);
        }
    }

    [Fact]
    public async Task The_same_callback_registered_twice_is_heard_twice_and_its_registrations_taken_away_one_by_one()
    {
        var ticks = TicksOf();
        var heard = new List<string>();
        var callback = HeardBy(heard, "heard");

        await using var first = await ticks.Register(JsonOf("null"), callback).WaitAsync(Patience, Cancelled);
        await using var between = await ticks.Register(JsonOf("null"), HeardBy(heard, "between")).WaitAsync(Patience, Cancelled);

        var last = await ticks.Register(JsonOf("null"), callback).WaitAsync(Patience, Cancelled);

        await Tick(1);
        await last.Unregister().WaitAsync(Patience, Cancelled);
        await last.Unregister().WaitAsync(Patience, Cancelled);
        await Tick(2);

        // the one taken away is the registration's own: the earliest keeps its turn
        Assert.Equal(["heard 1", "between 1", "heard 1", "heard 2", "between 2"], heard);
    }

    [Fact]
    public async Task A_callback_taken_away_before_a_notification_is_handed_on_does_not_hear_it_and_one_registered_by_then_does()
    {
        var ticks = TicksOf();
        var heard = new List<string>();
        var changes = new List<Task>();

        await using var stays = await ticks.Register(JsonOf("null"), HeardBy(heard, "stays")).WaitAsync(Patience, Cancelled);
        await using var taken = await ticks.Register(JsonOf("null"), HeardBy(heard, "taken away")).WaitAsync(Patience, Cancelled);

        // told between the reading and the callbacks
        _services.Debug += (_, step) =>
        {
            if (step.Type == DebugType.Notification && changes.Count == 0)
            {
                changes.Add(taken.Unregister());
                changes.Add(ticks.Register(JsonOf("null"), HeardBy(heard, "registered")));
            }
        };

        await Tick(1);
        await Task.WhenAll(changes).WaitAsync(Patience, Cancelled);
        Assert.Equal(["stays 1", "registered 1"], heard);
    }

    // the TypeScript side traces the failure; here the router reports it
    // spec 17.2.3
    [Fact]
    public async Task A_trigger_never_registered_is_an_invalid_operation_a_payload_that_does_not_decode_a_failure_reported()
    {
        var ticks = TicksOf();
        var heard = new List<string>();

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return ticks.Trigger("1"u8.ToArray()).WaitAsync(Patience, Cancelled);
        });

        await using var registration = await ticks.Register(JsonOf("null"), HeardBy(heard, "heard")).WaitAsync(Patience, Cancelled);

        _clientEnd.Deliver(EnvelopeCodec.WriteEnvelope(new Envelope
        {
            Header = new NotificationHeader { CallId = SubscribedCallId },
            Payload = "{not json"u8.ToArray(),
        }));
        await Settle();

        var failure = Assert.IsType<FailureException>(Assert.Single(_errors));

        Assert.Equal((ushort)ProtocolCode.PayloadUndecodable, failure.Code);
        Assert.Equal(FailureOrigin.Local, failure.Origin);
        Assert.Equal(RouterSide.Client, failure.Side);
        Assert.Equal(InteropProcedures.Ticks.Procedure.Address, failure.ProcedureAddress);
        Assert.Null(failure.Header);
        Assert.NotNull(failure.InnerException);
        Assert.Empty(heard);
    }

    [Fact]
    public void A_notification_asked_for_by_another_copy_of_its_message_is_given_typed_by_it_and_by_another_message_refused()
    {
        var first = CopyOf(FirstCopy());
        var second = CopyOf(SecondCopy());

        Assert.NotSame((object)first, second);
        Assert.Same(first, CopyOf(FirstCopy()));
        Assert.Same(second, CopyOf(SecondCopy()));

        foreach (var refused in new Action[]
        {
            // the same types, of another message
            () =>
            {
                CopyOf(FirstCopy("test.Tock"));
            },
            () =>
            {
                CopyOf(SecondCopy("test.Tock"));
            },
            // an application's own codec, which names no message, of another type
            () =>
            {
                _services.GetNotification(InteropProcedures.Ticks.Procedure, new NotificationDependencies<string, string, string>
                {
                    Serializer = new NotificationCodecs<string, string, string> { Notification = PayloadCodecs.Text, Request = PayloadCodecs.Text, Result = PayloadCodecs.Text },
                });
            },
        })
        {
            Assert.EndsWith("is already a notification of other payloads", Assert.Throws<InvalidOperationException>(refused).Message, StringComparison.Ordinal);
        }

        Assert.EndsWith("is already a notification with no window, not window 1", Assert.Throws<InvalidOperationException>(() =>
        {
            CopyOf(SecondCopy(), window: 1);
        }).Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_notification_asked_for_again_by_the_same_codecs_goes_by_the_rules_and_the_unsubscribe_of_its_own_ask_and_is_read_once()
    {
        var one = FirstCopy();
        var two = SecondCopy();
        var heard = new List<string>();
        var left = new List<string>();
        var subscribed = 0u;
        var judgings = new List<bool?>();
        var unsubscribe = Leaving("its own");
        RequestValidator<JsonElement> rules = (_, options) =>
        {
            judgings.Add(options.FailFast);

            return Judged.None;
        };
        var first = Asked(Leaving("the first"));
        var again = Asked(unsubscribe);
        var judged = Asked(unsubscribe, new RequestJudge<JsonElement>(rules, (false, _services)));
        var failingFast = Asked(unsubscribe, new RequestJudge<JsonElement>(rules, (true, _services)));

        // four asks that differ, and each again
        Assert.Equal(4, new HashSet<object> { first, again, judged, failingFast }.Count);
        Assert.Same(again, Asked(unsubscribe));
        Assert.Same(judged, Asked(unsubscribe, new RequestJudge<JsonElement>(rules, (false, _services))));
        Assert.Same(failingFast, Asked(unsubscribe, new RequestJudge<JsonElement>(rules, (true, _services))));

        var second = CopyOf(two);
        var registered = await failingFast.Register(JsonOf("null"), HeardBy(heard, "failing fast")).WaitAsync(Patience, Cancelled);
        var joined = await first.Register(JsonOf("null"), HeardBy(heard, "first")).WaitAsync(Patience, Cancelled);
        var alike = await judged.Register(JsonOf("null"), HeardBy(heard, "judged")).WaitAsync(Patience, Cancelled);
        var alongside = await second.Register(new Copied(JsonOf("null")), (copied) =>
        {
            heard.Add($"second {copied.Value.GetInt32()}");

            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);

        subscribed = SubscribedCallId;

        // the one that asks is judged, by its own rules, and none that joins it
        Assert.Equal([true], judgings);

        await Tick(1);
        Assert.Equal(["failing fast 1", "first 1", "judged 1", "second 1"], heard);
        // the answer of its request too, by the first of them
        Assert.Equal((2, 1), (one.Read, two.Read));

        // the one that asked is out first: what it was given leaves all the same, by its call and its answer
        foreach (var registration in new[] { registered, joined, alike, alongside })
        {
            Assert.Empty(left);
            await registration.Unregister().WaitAsync(Patience, Cancelled);
        }

        Assert.Equal(["its own True null"], left);

        // the next subscription goes by the ask of the one that makes it
        var next = await first.Register(JsonOf("null"), HeardBy(heard, "")).WaitAsync(Patience, Cancelled);

        await next.Unregister().WaitAsync(Patience, Cancelled);
        Assert.Equal([true], judgings);

        next = await judged.Register(JsonOf("null"), HeardBy(heard, "")).WaitAsync(Patience, Cancelled);

        await next.Unregister().WaitAsync(Patience, Cancelled);
        Assert.Equal([true, false], judgings);
        Assert.Equal(["its own True null", "the first False null", "its own False null"], left);

        INotification<JsonElement, JsonElement> Asked(Func<uint, JsonElement, Task> leaving, RequestJudge<JsonElement>? judge = null)
        {
            return _services.GetNotification(
                InteropProcedures.Ticks.Procedure,
                new NotificationDependencies<JsonElement, JsonElement, JsonElement>
                {
                    Serializer = new NotificationCodecs<JsonElement, JsonElement, JsonElement> { Judge = judge, Notification = one, Request = one, Result = one },
                    Unsubscribe = leaving,
                });
        }

        Func<uint, JsonElement, Task> Leaving(string name)
        {
            return (callId, answer) =>
            {
                left.Add($"{name} {callId == subscribed} {answer.GetRawText()}");

                return Task.CompletedTask;
            };
        }
    }

    [Fact]
    public async Task Each_of_two_codecs_an_application_wrote_asks_and_hears_by_itself_and_one_that_does_not_read_the_form_asked_for_is_reported()
    {
        var (one, two) = (new JsonNotifications(), new JsonNotifications());
        var first = WrittenBy(one);
        var second = WrittenBy(two);
        var heard = new List<string>();

        await using var registered = await second.Register(JsonOf("null"), HeardBy(heard, "second")).WaitAsync(Patience, Cancelled);
        await using var joined = await first.Register(JsonOf("null"), HeardBy(heard, "first")).WaitAsync(Patience, Cancelled);

        // each writes its own request, which tells that both ask for the same; the one that subscribes
        // reads its answer
        await Tick(1);
        Assert.Equal(["second 1", "first 1"], heard);
        Assert.Equal(["request", "result", "notification"], two.Calls);
        Assert.Equal(["request", "notification"], one.Calls);
        Assert.Equal(1, Subscriptions());

        // a server notifies in the form it was asked in: one that joined and does not read it hears nothing
        one.Refusal = "another form";
        await Tick(2);
        await SettleUntil(() =>
        {
            return !_errors.IsEmpty && heard.Count > 2;
        });
        Assert.Equal(["second 1", "first 1", "second 2"], heard);

        var refused = Assert.IsType<FailureException>(Assert.Single(_errors));

        Assert.Equal(((ushort)ProtocolCode.PayloadUndecodable, "another form"), (refused.Code, refused.Detail));
    }

    [Fact]
    public async Task A_copy_whose_codec_does_not_read_the_form_asked_for_hears_nothing_until_the_subscription_ends_also_once_the_one_that_asked_has_left()
    {
        var (one, two) = (new JsonNotifications(), new JsonNotifications { Refusal = "another form" });
        var heard = new List<string>();
        var first = await WrittenBy(one).Register(JsonOf("null"), HeardBy(heard, "first")).WaitAsync(Patience, Cancelled);
        var second = await WrittenBy(two).Register(JsonOf("null"), HeardBy(heard, "second")).WaitAsync(Patience, Cancelled);

        await Tick(1);
        await first.Unregister().WaitAsync(Patience, Cancelled);
        await Tick(2);

        // reported each time, and no request goes for the one that stays
        await SettleUntil(() =>
        {
            return _errors.Count > 1;
        });
        Assert.Equal(["first 1"], heard);
        Assert.Equal(["request", "notification", "notification"], two.Calls);
        Assert.Equal(1, Subscriptions());

        // left too, it asks in its own form as it registers again
        await second.Unregister().WaitAsync(Patience, Cancelled);
        two.Refusal = null;

        await using var again = await WrittenBy(two).Register(JsonOf("null"), HeardBy(heard, "second")).WaitAsync(Patience, Cancelled);

        await Tick(3);
        await SettleUntil(() =>
        {
            return heard.Count > 1;
        });
        Assert.Equal(["first 1", "second 3"], heard);
        Assert.Equal(["request", "notification", "notification", "request", "result", "notification"], two.Calls);
        Assert.Equal(2, _errors.Count);
    }

    [Fact]
    public void An_applications_serializer_is_a_copy_of_its_own_but_the_same_object_or_codecs_of_the_same_functions()
    {
        var one = new JsonNotifications();
        var first = WrittenBy(one);

        Assert.Same(first, WrittenBy(one));
        Assert.NotSame(first, WrittenBy(new JsonNotifications()));

        // codecs made of functions, as a service client gives them
        Func<ReadOnlyMemory<byte>, JsonElement> decode = PayloadCodecs.Json.Decode;
        Func<JsonElement, ReadOnlyMemory<byte>> encode = PayloadCodecs.Json.Encode;
        var made = Described(PayloadCodecs.Of(decode, encode));

        Assert.Same(made, Described(PayloadCodecs.Of(decode, encode)));
        Assert.Same(Described(PayloadCodecs.Json), Described(PayloadCodecs.Json));
        Assert.Equal(4, new HashSet<object>
        {
            first,
            made,
            Described(PayloadCodecs.Json),
            Described(PayloadCodecs.Of(decode, (value) => { return encode(value); })),
        }.Count);

        // ! never by the equality it defines
        Assert.NotSame(Described(new Equated()), Described(new Equated()));

        // of the same type, two copies of a message: the second told by the first's name
        Assert.NotSame((object)CopyOf(FirstCopy()), CopyOf(SecondCopy()));

        INotification<JsonElement, JsonElement> Described(IPayloadCodec<JsonElement> codec)
        {
            return WrittenBy(new NotificationCodecs<JsonElement, JsonElement, JsonElement> { Notification = codec, Request = codec, Result = codec });
        }
    }

    [Fact]
    public async Task A_handle_nothing_holds_any_more_is_let_go_of_by_the_collector_and_one_whose_callback_listens_is_kept()
    {
        var heard = new List<string>();
        var left = new List<string>();
        var one = FirstCopy();

        _ = CopyOf(one);

        var (spent, listening, registration) = await Asked();

        await SettleUntil(() =>
        {
            GC.Collect();
            GC.WaitForPendingFinalizers();

            return !spent.IsAlive;
        });
        Assert.True(listening.IsAlive);
        await Tick(1);
        Assert.Equal(["its own 1"], heard);

        await registration.Unregister().WaitAsync(Patience, Cancelled);
        Assert.Equal(["its own"], left);

        // in a frame of its own, so that nothing of the test holds them
        [MethodImpl(MethodImplOptions.NoInlining)]
        async Task<(WeakReference Spent, WeakReference Listening, INotificationRegistration Registration)> Asked()
        {
            var handle = Asking("its own");
            var registered = await handle.Register(JsonOf("null"), HeardBy(heard, "its own")).WaitAsync(Patience, Cancelled);

            return (new WeakReference(Asking("spent")), new WeakReference(handle), registered);
        }

        INotification<JsonElement, JsonElement> Asking(string name)
        {
            return _services.GetNotification(
                InteropProcedures.Ticks.Procedure,
                new NotificationDependencies<JsonElement, JsonElement, JsonElement>
                {
                    Serializer = new NotificationCodecs<JsonElement, JsonElement, JsonElement> { Notification = one, Request = one, Result = one },
                    // written in place: another at each ask
                    Unsubscribe = (_, _) =>
                    {
                        left.Add(name);

                        return Task.CompletedTask;
                    },
                });
        }
    }

    [Fact]
    public async Task A_copy_nothing_holds_any_more_is_let_go_of_by_the_collector_and_one_a_callback_listens_by_is_kept()
    {
        var first = CopyOf(FirstCopy());
        var heard = new List<string>();
        var (listening, spent, registration) = await Asked();

        await SettleUntil(() =>
        {
            GC.Collect();
            GC.WaitForPendingFinalizers();

            return Array.TrueForAll(spent, (gone) =>
            {
                return !gone.IsAlive;
            });
        });
        Assert.True(listening.IsAlive);
        Assert.Same(first, CopyOf(FirstCopy()));
        await Tick(1);
        Assert.Equal(["its own 1"], heard);
        await registration.Unregister().WaitAsync(Patience, Cancelled);

        // in a frame of its own, so that nothing of the test holds them
        [MethodImpl(MethodImplOptions.NoInlining)]
        async Task<(WeakReference Listening, WeakReference[] Spent, INotificationRegistration Registration)> Asked()
        {
            var (listens, message, written) = (new JsonNotifications(), SecondCopy(), new JsonNotifications());

            _ = CopyOf(message);
            _ = WrittenBy(written);

            var registered = await WrittenBy(listens).Register(JsonOf("null"), HeardBy(heard, "its own")).WaitAsync(Patience, Cancelled);

            return (new WeakReference(listens), [new WeakReference(message), new WeakReference(written)], registered);
        }
    }

    [Fact]
    public async Task Two_copies_of_a_notification_share_a_subscription_each_reads_by_its_own_codec_once_and_the_last_of_both_leaves()
    {
        var one = FirstCopy();
        var two = SecondCopy();
        var first = CopyOf(one);
        var second = CopyOf(two);
        var heard = new List<string>();
        var registered = await first.Register(JsonOf("null"), HeardBy(heard, "a")).WaitAsync(Patience, Cancelled);

        // the answer of its request, then the notification: a copy nobody listens on reads neither
        await Tick(1);
        Assert.Equal((2, 0), (one.Read, two.Read));

        var also = await second.Register(new Copied(JsonOf("null")), (copied) =>
        {
            heard.Add($"b {copied.Value.GetInt32()}");

            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);

        Assert.True(_client.HasNotification(first));
        Assert.True(_client.HasNotification(second));
        await Tick(2);
        Assert.Equal((3, 1), (one.Read, two.Read));

        await registered.Unregister().WaitAsync(Patience, Cancelled);
        await Tick(3);
        Assert.Equal((3, 2), (one.Read, two.Read));
        Assert.Equal(["a 1", "a 2", "b 2", "b 3"], heard);
        Assert.DoesNotContain(_sent, (header) =>
        {
            return header is CancelHeader;
        });

        await also.Unregister().WaitAsync(Patience, Cancelled);
        await Settle();
        Assert.Equal(1, Subscriptions());
        Assert.Single(_sent, (header) =>
        {
            return header is CancelHeader cancel && cancel.CallId == SubscribedCallId;
        });
        Assert.False(_client.HasNotification(first));
        Assert.False(_client.HasNotification(second));
        Assert.Empty(_errors);
    }

    [Fact]
    public async Task Callbacks_of_two_copies_are_called_in_the_order_they_registered()
    {
        var one = FirstCopy();
        var two = SecondCopy();
        var first = CopyOf(one);
        var second = CopyOf(two);
        var heard = new List<string>();

        Func<Copied, Task> Copy(string name)
        {
            return (copied) =>
            {
                heard.Add($"{name} {copied.Value.GetInt32()}");

                return Task.CompletedTask;
            };
        }

        await using var registered = await second.Register(new Copied(JsonOf("null")), Copy("b")).WaitAsync(Patience, Cancelled);
        await using var then = await first.Register(JsonOf("null"), HeardBy(heard, "a")).WaitAsync(Patience, Cancelled);
        await using var after = await second.Register(new Copied(JsonOf("null")), Copy("c")).WaitAsync(Patience, Cancelled);
        await using var last = await first.Register(JsonOf("null"), HeardBy(heard, "d")).WaitAsync(Patience, Cancelled);

        await Tick(1);
        Assert.Equal(["b 1", "a 1", "c 1", "d 1"], heard);
        // once a copy, the second's the answer of its request too
        Assert.Equal((1, 2), (one.Read, two.Read));
    }

    [Fact]
    public async Task The_first_callback_of_a_copy_registered_while_another_reads_hears_the_next_notification()
    {
        var second = CopyOf(SecondCopy());
        var heard = new List<string>();
        var joining = new List<Task>();

        await using var first = await CopyOf(FirstCopy()).Register(JsonOf("null"), HeardBy(heard, "a")).WaitAsync(Patience, Cancelled);

        // told once the first copy has read, before the callbacks are called
        _services.Debug += (_, step) =>
        {
            if (step.Type == DebugType.Notification && joining.Count == 0)
            {
                joining.Add(second.Register(new Copied(JsonOf("null")), (copied) =>
                {
                    heard.Add($"b {copied.Value.GetInt32()}");

                    return Task.CompletedTask;
                }));
            }
        };

        await Tick(1);
        await Assert.Single(joining).WaitAsync(Patience, Cancelled);
        await Tick(2);
        Assert.Equal(["a 1", "a 2", "b 2"], heard);
    }

    [Fact]
    public async Task A_notification_that_comes_as_the_last_callback_leaves_is_read_by_the_copy_that_subscribed()
    {
        var one = FirstCopy();
        var two = SecondCopy();
        var left = new TaskCompletionSource();
        var heard = 0;

        two.Unsubscribe = (_, _) =>
        {
            return left.Task;
        };

        var first = CopyOf(one);
        var registered = await CopyOf(two).Register(new Copied(JsonOf("null")), (_) =>
        {
            heard += 1;

            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);
        var leaving = registered.Unregister();

        await Tick(1);
        // the answer of its request, then the notification, by the copy that asked alone
        await SettleUntil(() =>
        {
            return two.Read == 2;
        });
        Assert.Equal((0, 2), (one.Read, two.Read));
        Assert.False(leaving.IsCompleted);

        // also once another registered: its request has not gone
        var joining = first.Register(JsonOf("null"), (_) =>
        {
            heard += 1;

            return Task.CompletedTask;
        });

        await Tick(2);
        await SettleUntil(() =>
        {
            return one.Read + two.Read == 3;
        });
        Assert.Equal((0, 3), (one.Read, two.Read));
        Assert.Equal(0, heard);

        left.SetResult();
        await leaving.WaitAsync(Patience, Cancelled);
        await joining.WaitAsync(Patience, Cancelled);
        // the answer of its own request
        Assert.Equal((1, 3), (one.Read, two.Read));
        Assert.Equal(0, heard);
    }

    [Fact]
    public async Task Two_copies_registered_at_once_send_one_request_and_the_answer_is_read_by_the_copy_that_asked()
    {
        var left = new List<string>();
        var one = FirstCopy();
        var two = SecondCopy();

        one.Unsubscribe = (_, _) =>
        {
            left.Add("a");

            return Task.CompletedTask;
        };
        two.Unsubscribe = (callId, answer) =>
        {
            left.Add($"b {callId == SubscribedCallId} {answer.Value.GetRawText()}");

            return Task.CompletedTask;
        };

        var first = CopyOf(one);
        var second = CopyOf(two);
        var subscribing = second.Register(new Copied(JsonOf("null")), (_) => { return Task.CompletedTask; });
        var joining = first.Register(JsonOf("null"), Unheard);
        var asked = await subscribing.WaitAsync(Patience, Cancelled);
        var joined = await joining.WaitAsync(Patience, Cancelled);

        Assert.Equal((0, 1), (one.Read, two.Read));

        await asked.Unregister().WaitAsync(Patience, Cancelled);
        await joined.Unregister().WaitAsync(Patience, Cancelled);
        await Settle();
        Assert.Equal(1, Subscriptions());
        Assert.Equal(["b True null"], left);
        Assert.DoesNotContain(_sent, (header) =>
        {
            return header is CancelHeader;
        });
    }

    [Fact]
    public async Task A_second_copy_waiting_on_the_first_to_register_fails_as_the_first_is_cancelled_and_asks_anew_the_next_time()
    {
        var one = FirstCopy();
        var two = SecondCopy();
        var first = CopyOf(one);
        var second = CopyOf(two);
        using var givingUp = new CancellationTokenSource();

        // an end where nobody answers
        _clientEnd.Peer = new ServerEnd();

        var subscribing = first.Register(JsonOf("null"), Unheard, new RegistrationOptions { CancellationToken = givingUp.Token });
        var waiting = second.Register(new Copied(JsonOf("null")), (_) => { return Task.CompletedTask; });

        await SettleUntil(() =>
        {
            return Subscriptions() == 1;
        });
        await givingUp.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return subscribing.WaitAsync(Patience, Cancelled);
        });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return waiting.WaitAsync(Patience, Cancelled);
        });
        Assert.Equal(1, Subscriptions());

        _clientEnd.Peer = _serverEnd;
        await using var again = await second.Register(new Copied(JsonOf("null")), (_) => { return Task.CompletedTask; }).WaitAsync(Patience, Cancelled);

        // its own request, whose answer its codec read
        Assert.Equal(2, Subscriptions());
        Assert.Equal((0, 1), (one.Read, two.Read));
    }

    // spec 11.11
    [Fact]
    public async Task A_paced_subscription_two_copies_hear_credits_a_notification_once_both_settled_it()
    {
        var holding = new TaskCompletionSource();
        var heard = new List<string>();

        await using var first = await CopyOf(FirstCopy(), window: 1).Register(JsonOf("null"), HeardBy(heard, "a")).WaitAsync(Patience, Cancelled);
        await using var second = await CopyOf(SecondCopy(), window: 1).Register(new Copied(JsonOf("null")), (_) =>
        {
            return holding.Task;
        }).WaitAsync(Patience, Cancelled);

        await Tick(1);
        await Tick(2);
        Assert.Equal(["a 1"], heard);
        Assert.DoesNotContain(_sent, (header) =>
        {
            return header is CreditHeader;
        });

        holding.SetResult();
        await SettleUntil(() =>
        {
            return heard.Count == 2;
        });
        Assert.Equal(["a 1", "a 2"], heard);
        Assert.Contains(_sent, (header) =>
        {
            return header is CreditHeader { CreditEnd: 2 };
        });
        Assert.DoesNotContain(_sent, (header) =>
        {
            return header is CreditHeader { CreditEnd: > 3 };
        });
    }

    // spec 17.2.3
    [Fact]
    public async Task A_copy_that_does_not_read_a_notification_leaves_the_other_hearing_it_and_its_failure_is_reported_once()
    {
        const string SubscribedRefusal = "a required field unset";
        const string JoinedRefusal = "not its message";
        var one = FirstCopy();
        var two = SecondCopy();
        var heard = new List<string>();
        var traced = new ConcurrentQueue<(Exception? Error, DebugEvent Step)>();

        _services.Debug += (error, step) =>
        {
            traced.Enqueue((error, step));
        };

        await using var second = await CopyOf(two).Register(new Copied(JsonOf("null")), (_) =>
        {
            heard.Add("b");

            return Task.CompletedTask;
        }).WaitAsync(Patience, Cancelled);
        await using var first = await CopyOf(one).Register(JsonOf("null"), HeardBy(heard, "a")).WaitAsync(Patience, Cancelled);

        two.Refusal = SubscribedRefusal;
        await Tick(1);
        await SettleUntil(() =>
        {
            return !_errors.IsEmpty;
        });

        Assert.Equal(["a 1"], heard);
        var refusal = Assert.IsType<FailureException>(Assert.Single(_errors));
        Assert.Equal((ushort)ProtocolCode.PayloadUndecodable, refusal.Code);
        Assert.Equal(SubscribedRefusal, refusal.Detail);

        var step = Assert.Single(traced, (told) =>
        {
            return told.Step.Type == DebugType.Notification;
        });

        Assert.Null(step.Error);
        Assert.Equal(1, Assert.IsType<JsonElement>(step.Step.Rx).GetInt32());

        // the joined copy's failure is reported before the router reports the subscribing copy's
        one.Refusal = JoinedRefusal;
        await Tick(2);
        await SettleUntil(() =>
        {
            return _errors.Count == 3;
        });

        Assert.Equal(["a 1"], heard);
        Assert.Equal([SubscribedRefusal, JoinedRefusal, SubscribedRefusal], _errors.Select((error) =>
        {
            var failure = Assert.IsType<FailureException>(error);
            Assert.Equal((ushort)ProtocolCode.PayloadUndecodable, failure.Code);
            return failure.Detail;
        }));

        var failed = Assert.Single(traced, (told) =>
        {
            return told.Step.Type == DebugType.Notification && told.Error is not null;
        });

        Assert.Equal((ushort)ProtocolCode.PayloadUndecodable, Assert.IsType<FailureException>(failed.Error).Code);
        Assert.Equal(2, traced.Count((told) =>
        {
            return told.Step.Type == DebugType.Notification;
        }));
    }

    [Fact]
    public async Task Two_copies_dropped_with_their_connection_are_told_once_and_subscribe_anew_once()
    {
        var first = CopyOf(FirstCopy());
        var second = CopyOf(SecondCopy());
        var dropped = new ConcurrentQueue<Procedure>();

        _services.Dropped += (procedure, _) =>
        {
            dropped.Enqueue(procedure);
        };

        var before = await first.Register(JsonOf("null"), Unheard).WaitAsync(Patience, Cancelled);

        await using var also = await second.Register(new Copied(JsonOf("null")), (_) => { return Task.CompletedTask; }).WaitAsync(Patience, Cancelled);

        _clientEnd.CloseConnection();
        await SettleUntil(() =>
        {
            return !dropped.IsEmpty;
        });
        Assert.Single(dropped);

        // of the connection before, it takes nothing away
        await using var again = await second.Register(new Copied(JsonOf("null")), (_) => { return Task.CompletedTask; }).WaitAsync(Patience, Cancelled);
        await using var joined = await first.Register(JsonOf("null"), Unheard).WaitAsync(Patience, Cancelled);

        await before.Unregister().WaitAsync(Patience, Cancelled);
        Assert.Equal(2, Subscriptions());
        Assert.True(_client.HasNotification(second));
    }

    // a message's value of a second copy, another type of the same payload
    private sealed record Copied(JsonElement Value);

    // a codec equal to any other of its type
    private sealed record Equated : IPayloadCodec<JsonElement>
    {
        public JsonElement Decode(ReadOnlyMemory<byte> payload)
        {
            return PayloadCodecs.Json.Decode(payload);
        }

        public ReadOnlyMemory<byte> Encode(JsonElement value)
        {
            return PayloadCodecs.Json.Encode(value);
        }
    }

    // a codec that names its message as a generated one's does, and counts what it reads
    private sealed class MessageCopy<T>(string message, (Func<JsonElement, T> Read, Func<T, JsonElement> Write) reading) : IPayloadCodec<T>, IMessageCodec
    {
        private int _read;

        public string Message { get; } = message;

        public int Read
        {
            get
            {
                return Volatile.Read(ref _read);
            }
        }

        public string? Refusal { get; set; }

        public Func<uint, T, Task>? Unsubscribe { get; set; }

        public T Decode(ReadOnlyMemory<byte> payload)
        {
            Interlocked.Increment(ref _read);

            return Refusal is { } reason ? throw new FormatException(reason) : reading.Read(new JsonPayloads().Decode(payload));
        }

        public ReadOnlyMemory<byte> Encode(T value)
        {
            return new JsonPayloads().Encode(reading.Write(value));
        }

        public ReadOnlyMemory<byte> InOrder(ReadOnlyMemory<byte> payload)
        {
            return payload;
        }
    }

    // JSON, in UTF-8, for a subscribing request, its answer and its notifications
    private sealed class JsonNotifications : INotificationSerializerClient<JsonElement, JsonElement, JsonElement>
    {
        // what it wrote and read, in their order
        public ConcurrentQueue<string> Calls { get; } = new();

        public string? Refusal { get; set; }

        public ReadOnlyMemory<byte> Encode(JsonElement request)
        {
            Calls.Enqueue("request");

            return new JsonPayloads().Encode(request);
        }

        public JsonElement Decode(ReadOnlyMemory<byte> response)
        {
            Calls.Enqueue("result");

            return new JsonPayloads().Decode(response);
        }

        public JsonElement DecodeNotification(ReadOnlyMemory<byte> notification)
        {
            Calls.Enqueue("notification");

            return Refusal is { } reason ? throw new FormatException(reason) : new JsonPayloads().Decode(notification);
        }
    }

    private sealed class ClientEnd : IRouterClientTransport
    {
        // its router paused and resumed it, which hands what it hands all the same: no test of
        // this one's reaches a bound
        public void Pause()
        {
        }

        public void Resume()
        {
        }

        public TimeProvider Clock { get; init; } = TimeProvider.System;

        public event Action<TransportMessage>? Message;

        public event Action<bool, bool>? Close;

        public ServerEnd? Peer { get; set; }

        public void Deliver(ReadOnlyMemory<byte> bytes)
        {
            Message?.Invoke(new TransportMessage(bytes.ToArray(), false));
        }

        public void CloseConnection()
        {
            Close?.Invoke(false, false);
        }

        public Task Send(TransportMessage message)
        {
            var bytes = message.Bytes;

            Peer!.Deliver(bytes);

            return Task.CompletedTask;
        }
    }

    private sealed class ServerEnd : IServerTransport
    {
        // its router paused and resumed it, which hands what it hands all the same: no test of
        // this one's reaches a bound
        public void Pause(string connectionHandle)
        {
        }

        public void Resume(string connectionHandle)
        {
        }

        public string? Type
        {
            get
            {
                return TransportTypes.WebSocket;
            }
        }

        public TimeProvider Clock { get; init; } = TimeProvider.System;

        public event Action<string>? Connection;

        public event Action<TransportMessage, string>? Message;

        public event Action<bool, string>? Close;

        public ClientEnd? Peer { get; set; }

        public void Open()
        {
            Connection?.Invoke(Handle);
        }

        public void Deliver(ReadOnlyMemory<byte> bytes)
        {
            Message?.Invoke(new TransportMessage(bytes.ToArray(), false), Handle);
        }

        public void Closed()
        {
            Close?.Invoke(false, Handle);
        }

        public Task<bool> CloseConnection(string connectionHandle)
        {
            return Task.FromResult(false);
        }

        public Task Shutdown()
        {
            return Task.CompletedTask;
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            var bytes = message.Bytes;

            Peer!.Deliver(bytes);

            return Task.CompletedTask;
        }
    }
}
