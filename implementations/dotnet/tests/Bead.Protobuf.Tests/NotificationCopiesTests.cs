using System.Threading.Channels;
using Google.Protobuf;
using Alone = Bead.Protobuf.Tests.Codec.Alone;
using Copied = Bead.Protobuf.Tests.Copy.Toned;
using Toned = Bead.Protobuf.Tests.Codec.Toned;

namespace Bead.Protobuf.Tests;

/// <summary>
/// A notification whose message is generated twice from one <c>.proto</c>, as a program holds it of
/// two client sides over one Bead client: one subscription, each side hearing its own copy.
/// </summary>
public sealed class NotificationCopiesTests
{
    // constants

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private sealed class News;

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    // the one procedure of the service, as code generated of `T` describes it
    private static RequestProcedure<News, T, T, T, NoFailure> Described<T>(RequestValidator<T>? validate = null)
        where T : IMessage<T>, new()
    {
        return new RequestProcedure<News, T, T, T, NoFailure>(
            new Bead.Procedure { ServiceId = 2, ProcedureId = 1, ProcedureName = "hear", ServiceRevision = 1 },
            new ProcedureBindings<T, T, T>
            {
                Admission = AdmissionRule.None,
                Notification = ProtoCodecs.Of<T>(),
                Request = ProtoCodecs.Of<T>(),
                Result = ProtoCodecs.Of<T>(),
                Validate = validate,
            });
    }

    // the same procedure's notification, by the manager, its serializer made of its codecs
    private static INotification<T, T> Asked<T>(Client<MemoryTransportClient> client)
        where T : IMessage<T>, new()
    {
        return client.Services.GetNotification(
            new Bead.Procedure { ServiceId = 2, ProcedureId = 2, ProcedureName = "listen", ServiceRevision = 1 },
            new NotificationDependencies<T, T, T>
            {
                Serializer = new NotificationCodecs<T, T, T>
                {
                    Notification = ProtoCodecs.Of<T>(),
                    Request = ProtoCodecs.Of<T>(),
                    Result = ProtoCodecs.Of<T>(),
                },
            });
    }

    // definition

    [Fact]
    public async Task Two_client_sides_generated_from_one_proto_share_a_subscription_and_each_hears_it()
    {
        await using var transport = new MemoryTransportServer();
        await using var server = new Server<string>(transport);
        await using var client = new Client<MemoryTransportClient>(new MemoryTransportClient());
        var heard = Channel.CreateUnbounded<string>();
        var asked = Channel.CreateUnbounded<string>();
        var described = Described<Toned>();
        var served = new ServiceServer<News>([described]);

        served.On(described, async (request, response) =>
        {
            await asked.Writer.WriteAsync(request.Payload.Word, Cancelled);
            await response.Answer(request.Payload);
        });
        served.Offer(server);
        await transport.Start();
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = transport, CancellationToken = Cancelled });

        var (one, two) = (Described<Toned>(), Described<Copied>());
        var first = new ServiceClient<News>([one], client).NotificationOf(one);
        var second = new ServiceClient<News>([two], client).NotificationOf(two);

        await using var hearing = await first.Register(new Toned { Word = "one" }, async (toned) =>
        {
            await heard.Writer.WriteAsync($"first {toned.Word}", Cancelled);
        }).WaitAsync(Patience, Cancelled);
        await using var also = await second.Register(new Copied { Word = "two" }, async (copied) =>
        {
            await heard.Writer.WriteAsync($"second {copied.Word}", Cancelled);
        }).WaitAsync(Patience, Cancelled);

        await served.NotifierOf(described)(new Toned { Word = "news" }).WaitAsync(Patience, Cancelled);
        Assert.Equal(["first news", "second news"], new[]
        {
            await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled),
            await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled),
        });

        // the first to register asks for both: what the second gives goes nowhere
        asked.Writer.Complete();
        Assert.Equal(["one"], await asked.Reader.ReadAllAsync(Cancelled).ToListAsync(Cancelled));

        // the manager asked for each copy gives it too
        var known = Asked<Toned>(client);

        Assert.NotSame((object)known, Asked<Copied>(client));
        Assert.Same(known, Asked<Toned>(client));

        // another message, whatever its type, is another payload
        Assert.Equal("2/1 is already a notification of other payloads", Assert.Throws<InvalidOperationException>(() =>
        {
            return new ServiceClient<News>([Described<Alone>()], client);
        }).Message);
    }

    [Fact]
    public async Task A_second_client_side_of_a_later_version_asks_and_hears_by_its_own_codec()
    {
        await using var transport = new MemoryTransportServer();
        await using var server = new Server<string>(transport);
        await using var client = new Client<MemoryTransportClient>(new MemoryTransportClient());
        var told = Channel.CreateUnbounded<string>();
        var judging = new ServiceClientOptions<News> { Validates = true };

        RequestValidator<T> Judged<T>(string name)
        {
            return (_, _) =>
            {
                Assert.True(told.Writer.TryWrite($"judged by the {name}'s rules"));

                return Bead.Judged.None;
            };
        }

        var (older, later) = (Described(Judged<Toned>("first")), Described(Judged<Copied>("second")));
        var offered = Described<Copied>();
        var served = new ServiceServer<News>([offered]);

        served.On(offered, async (request, response) =>
        {
            await told.Writer.WriteAsync($"asked {request.Payload.Word} {request.Payload.Note}", Cancelled);
            await response.Answer(request.Payload);
        });
        served.Offer(server);
        await transport.Start();
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = transport, CancellationToken = Cancelled });

        var first = new ServiceClient<News>([older], client, judging).NotificationOf(older);
        var second = new ServiceClient<News>([later], client, judging).NotificationOf(later);

        // the later registers first, a field of its version set
        await using var hearing = await second.Register(new Copied { Word = "news", Note = "utc" }, async (copied) =>
        {
            await told.Writer.WriteAsync($"second {copied.Word} {copied.Note}", Cancelled);
        }).WaitAsync(Patience, Cancelled);
        await using var also = await first.Register(new Toned(), async (toned) =>
        {
            await told.Writer.WriteAsync($"first {toned.Word}", Cancelled);
        }).WaitAsync(Patience, Cancelled);

        await served.NotifierOf(offered)(new Copied { Word = "news", Note = "more" }).WaitAsync(Patience, Cancelled);

        foreach (var expected in new[] { "judged by the second's rules", "asked news utc", "second news more", "first news" })
        {
            Assert.Equal(expected, await told.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled));
        }
    }
}
