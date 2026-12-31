namespace Bead.Tests;

// a registration whose request differs from the one that subscribed: refused, or joined when it asks
public sealed partial class ServiceManagerTests
{
    private static readonly RegistrationOptions Joining = new() { JoinExisting = true };

    private static string[] SentBy(RecordingRouter router)
    {
        return [.. router.Requests.Select((asked) =>
        {
            return asked.Payload.Value;
        })];
    }

    private static async Task<DifferentRequestException> RefusedBy(Task<INotificationRegistration> registering)
    {
        return await Assert.ThrowsAsync<DifferentRequestException>(() =>
        {
            return registering.WaitAsync(Patience, Cancelled);
        });
    }

    [Fact]
    public async Task A_registration_whose_request_differs_is_refused_under_way_or_held_and_the_subscription_goes_on()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var heard = new List<string>();
        var notification = new ServiceManager(router).GetNotification(Echo, Notified());
        var answered = new TaskCompletionSource<RouterResult>(TaskCreationOptions.RunContinuationsAsynchronously);

        router.Answer = (_) =>
        {
            return answered.Task;
        };

        var first = notification.Register(new Text("1"), HeardBy(heard, "first"));
        var refused = await RefusedBy(notification.Register(new Text("2"), HeardBy(heard, "second")));

        Assert.Equal(Echo, refused.Procedure);
        Assert.Equal("echo is subscribed, or being subscribed, and not by this request: leave that subscription first, or join it as it is", refused.Message);
        answered.SetResult(ResultOf(Encode(new Text("ok"))));
        await first.WaitAsync(Patience, Cancelled);
        await RefusedBy(notification.Register(new Text("2"), HeardBy(heard, "second")));
        await notification.Register(new Text("1"), HeardBy(heard, "third"), new RegistrationOptions { Timeout = Patience }).WaitAsync(Patience, Cancelled);
        await router.Deliver(Echo.Address, new Text("news")).WaitAsync(Patience, Cancelled);

        Assert.Equal(["first news", "third news"], heard);
        Assert.Equal(["1"], SentBy(router));
    }

    [Fact]
    public async Task A_registration_that_joins_the_existing_one_hears_what_another_request_asked_for_and_asks_for_itself_with_none()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var heard = new List<string>();
        var notification = new ServiceManager(router).GetNotification(Echo, Notified());
        var one = await notification.Register(new Text("1"), HeardBy(heard, "one"), Joining).WaitAsync(Patience, Cancelled);

        await notification.Register(new Text("2"), HeardBy(heard, "two"), Joining).WaitAsync(Patience, Cancelled);
        await router.Deliver(Echo.Address, new Text("news")).WaitAsync(Patience, Cancelled);

        // the subscription is the first request's still, whoever stays on it
        await one.Unregister().WaitAsync(Patience, Cancelled);
        await RefusedBy(notification.Register(new Text("2"), Unheard));
        await notification.Register(new Text("1"), Unheard).WaitAsync(Patience, Cancelled);

        Assert.Equal(["one news", "two news"], heard);
        Assert.Equal(["1"], SentBy(router));
    }

    [Fact]
    public async Task A_different_request_opens_its_own_as_the_last_callback_leaves_after_a_drop_and_once_the_first_failed()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var notification = new ServiceManager(router).GetNotification(Echo, Notified());
        var gate = new TaskCompletionSource();
        var one = await notification.Register(new Text("1"), Unheard).WaitAsync(Patience, Cancelled);

        router.UnregisterGate = gate.Task;

        var left = one.Unregister();
        var two = notification.Register(new Text("2"), Unheard);

        await RefusedBy(notification.Register(new Text("1"), Unheard));
        gate.SetResult();
        await Task.WhenAll(left, two).WaitAsync(Patience, Cancelled);
        router.Drop();

        // dropped while its request is in flight: what fails late takes nothing from the one after it
        var answered = new TaskCompletionSource<RouterResult>(TaskCreationOptions.RunContinuationsAsynchronously);

        router.Answer = (_) =>
        {
            return answered.Task;
        };

        var three = notification.Register(new Text("3"), Unheard);

        Assert.Equal(["1", "2", "3"], SentBy(router));
        router.Drop();
        router.Answer = EchoOf;

        var four = notification.Register(new Text("4"), Unheard);

        answered.SetException(new IOException("gone"));
        await Assert.ThrowsAnyAsync<Exception>(() =>
        {
            return three.WaitAsync(Patience, Cancelled);
        });
        await four.WaitAsync(Patience, Cancelled);
        await notification.Register(new Text("4"), Unheard).WaitAsync(Patience, Cancelled);
        await RefusedBy(notification.Register(new Text("3"), Unheard));
        router.Drop();

        var refusing = new TaskCompletionSource<RouterResult>(TaskCreationOptions.RunContinuationsAsynchronously);

        router.Answer = (_) =>
        {
            return refusing.Task;
        };

        // an equal one fails as the one it joined
        Task[] failing = [notification.Register(new Text("5"), Unheard), notification.Register(new Text("5"), Unheard)];

        refusing.SetException(new IOException("refused"));

        foreach (var registering in failing)
        {
            await Assert.ThrowsAsync<IOException>(() =>
            {
                return registering.WaitAsync(Patience, Cancelled);
            });
        }

        router.Answer = EchoOf;
        await notification.Register(new Text("6"), Unheard).WaitAsync(Patience, Cancelled);

        Assert.Equal(["1", "2", "3", "4", "5", "6"], SentBy(router));
    }

    [Fact]
    public async Task A_different_request_made_as_the_first_is_cancelled_is_refused_until_that_one_has_settled()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var notification = new ServiceManager(router).GetNotification(Echo, Notified());
        var settling = new TaskCompletionSource<RouterResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var cancelling = new CancellationTokenSource();

        router.Answer = (_) =>
        {
            return settling.Task;
        };

        var first = notification.Register(new Text("1"), Unheard, new RegistrationOptions { CancellationToken = cancelling.Token });

        // cancelled, and its call not settled yet
        await cancelling.CancelAsync();
        await RefusedBy(notification.Register(new Text("2"), Unheard));
        settling.SetCanceled(cancelling.Token);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return first.WaitAsync(Patience, Cancelled);
        });
        router.Answer = EchoOf;
        await notification.Register(new Text("2"), Unheard).WaitAsync(Patience, Cancelled);

        Assert.Equal(["1", "2"], SentBy(router));
    }

    [Fact]
    public async Task Callbacks_of_a_notification_let_go_of_by_hand_hear_nothing_of_what_a_different_request_asks_for()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var heard = new List<string>();
        var notification = new ServiceManager(router).GetNotification(Echo, Notified());
        var first = await notification.Register(new Text("1"), HeardBy(heard, "first")).WaitAsync(Patience, Cancelled);

        await router.UnregisterNotification(notification).WaitAsync(Patience, Cancelled);
        await notification.Register(new Text("2"), HeardBy(heard, "second")).WaitAsync(Patience, Cancelled);
        // settled once each callback was called, in the order they registered
        await router.Deliver(Echo.Address, new Text("news")).WaitAsync(Patience, Cancelled);
        await first.Unregister().WaitAsync(Patience, Cancelled);
        await router.Deliver(Echo.Address, new Text("more")).WaitAsync(Patience, Cancelled);

        Assert.Equal(["second news", "second more"], heard);
        Assert.Equal(["1", "2"], SentBy(router));
    }

    [Fact]
    public async Task One_that_does_not_write_is_refused_by_its_own_error_and_one_held_by_hand_is_joined_when_asked()
    {
        var router = new RecordingRouter(RouterSide.Client);
        var unwritten = new IOException("does not write");
        var manager = new ServiceManager(router);
        var notification = manager.GetNotification(Echo, Notified());
        var other = manager.GetNotification(Echo, new NotificationDependencies<Text, Text, Text>
        {
            Serializer = new NotificationCodecs<Text, Text, Text> { Notification = new Unwriting(unwritten), Request = new Unwriting(unwritten), Result = new Unwriting(unwritten) },
        });

        await notification.Register(new Text("1"), Unheard).WaitAsync(Patience, Cancelled);
        Assert.Same(unwritten, await Assert.ThrowsAsync<IOException>(() =>
        {
            return other.Register(new Text("1"), Unheard).WaitAsync(Patience, Cancelled);
        }));
        await other.Register(new Text("1"), Unheard, Joining).WaitAsync(Patience, Cancelled);

        // held by hand, its request is not known, whatever subscribed before
        router.Drop();
        await router.RegisterNotification(notification).WaitAsync(Patience, Cancelled);
        await RefusedBy(notification.Register(new Text("1"), Unheard));
        await notification.Register(new Text("1"), Unheard, Joining).WaitAsync(Patience, Cancelled);
        Assert.Equal(["1"], SentBy(router));
    }

    [Theory]
    [InlineData("fit", "bad", false, "sent fit, subscribed, Tx fit, Rx fit")]
    [InlineData("bad", "fit", false, "52, Tx bad, Rx bad")]
    // a serializer written by hand has no rules, and reads no request back
    [InlineData("fit", "bad", true, "sent fit, subscribed, Tx fit, Rx fit")]
    public async Task A_request_is_judged_compared_sent_and_traced_as_it_was_given_whatever_its_caller_does_with_it_after(string given, string after, bool isByHand, string expected)
    {
        var gate = new TaskCompletionSource();
        var router = new RecordingRouter(RouterSide.Client) { SubscribeGate = gate.Task };
        var services = new ServiceManager(router);
        var told = new List<string>();
        var payload = Encode(new Text(given)).ToArray();
        var notification = services.GetNotification(Echo, new NotificationDependencies<ReadOnlyMemory<byte>, ReadOnlyMemory<byte>, ReadOnlyMemory<byte>>
        {
            Serializer = isByHand ? new RawByHand() : new NotificationCodecs<ReadOnlyMemory<byte>, ReadOnlyMemory<byte>, ReadOnlyMemory<byte>>
            {
                Judge = new RequestJudge<ReadOnlyMemory<byte>>((value, _) =>
                {
                    return Json.Decode(value).Value == "bad" ? new Judged { Violations = [new Violation { Message = "bad", RuleId = "fit" }] } : Judged.None;
                }, (false, services)),
                Notification = PayloadCodecs.Raw,
                Request = PayloadCodecs.Raw,
                Result = PayloadCodecs.Raw,
            },
        });

        services.Debug += (_, step) =>
        {
            told.Add($"{step.Direction} {Json.Decode(Assert.IsType<ReadOnlyMemory<byte>>(step.Tx)).Value}");
        };

        // its call goes once its router subscribed, past its caller's change
        var registering = Registering();

        Encode(new Text(after)).CopyTo(payload);
        // changed, it is another request
        await RefusedBy(Registering());
        gate.SetResult();

        string outcome;

        try
        {
            await registering.WaitAsync(Patience, Cancelled);
            outcome = "subscribed";
        }
        catch (FailureException refused)
        {
            outcome = $"{refused.Code}";
        }

        Assert.Equal(expected, string.Join(", ", [.. SentBy(router).Select((sent) =>
        {
            return $"sent {sent}";
        }), outcome, .. told]));

        Task<INotificationRegistration> Registering()
        {
            return notification.Register(payload, (_) =>
            {
                return Task.CompletedTask;
            });
        }
    }

    // bytes as they are, by a serializer an application wrote: it gives its caller's own
    private sealed class RawByHand : INotificationSerializerClient<ReadOnlyMemory<byte>, ReadOnlyMemory<byte>, ReadOnlyMemory<byte>>
    {
        public ReadOnlyMemory<byte> Encode(ReadOnlyMemory<byte> request)
        {
            return request;
        }

        public ReadOnlyMemory<byte> Decode(ReadOnlyMemory<byte> response)
        {
            return response;
        }

        public ReadOnlyMemory<byte> DecodeNotification(ReadOnlyMemory<byte> notification)
        {
            return notification;
        }
    }

    private sealed class Unwriting(Exception reason) : IPayloadCodec<Text>
    {
        public Text Decode(ReadOnlyMemory<byte> payload)
        {
            return Json.Decode(payload);
        }

        public ReadOnlyMemory<byte> Encode(Text value)
        {
            throw reason;
        }
    }
}
