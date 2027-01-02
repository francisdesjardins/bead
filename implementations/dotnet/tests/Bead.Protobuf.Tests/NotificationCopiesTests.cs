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

        // another message, whatever its type, is another payload
        Assert.Equal("2/1 is already a notification of other payloads", Assert.Throws<InvalidOperationException>(() =>
        {
            return new ServiceClient<News>([Described<Alone>()], client);
        }).Message);
    }

    // the codecs of each are made anew, and are one: what they do not read is told once
    [Fact]
    public async Task Two_client_sides_of_one_generated_descriptor_read_a_notification_once()
    {
        await using var transport = new MemoryTransportServer();
        await using var server = new Server<string>(transport);
        await using var client = new Client<MemoryTransportClient>(new MemoryTransportClient());
        var told = Channel.CreateUnbounded<string>();
        var raw = new RequestProcedure<News, ReadOnlyMemory<byte>, ReadOnlyMemory<byte>, ReadOnlyMemory<byte>, NoFailure>(
            Described<Toned>().Procedure,
            new ProcedureBindings<ReadOnlyMemory<byte>, ReadOnlyMemory<byte>, ReadOnlyMemory<byte>>
            {
                Admission = AdmissionRule.None,
                Notification = PayloadCodecs.Raw,
                Request = PayloadCodecs.Raw,
                Result = PayloadCodecs.Raw,
            });
        var served = new ServiceServer<News>([raw]);

        client.Router.Error += (error) =>
        {
            Assert.True(told.Writer.TryWrite($"{Assert.IsType<FailureException>(error).Code}"));
        };
        served.On(raw, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        served.Offer(server);
        await transport.Start();
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = transport, CancellationToken = Cancelled });

        await using var first = await Hearing("first");
        await using var second = await Hearing("second");

        await served.NotifierOf(raw)(new byte[] { 0xff }).WaitAsync(Patience, Cancelled);
        Assert.Equal($"{(ushort)ProtocolCode.PayloadUndecodable}", await Told());

        // ! sent once the first is reported: its reports are told in one turn, so a second would be in front of this one
        await served.NotifierOf(raw)(new Toned { Word = "news" }.ToByteArray()).WaitAsync(Patience, Cancelled);
        Assert.Equal(["first news", "second news"], new[] { await Told(), await Told() });

        async Task<string> Told()
        {
            return await told.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled);
        }

        Task<INotificationRegistration> Hearing(string name)
        {
            var described = Described<Toned>();

            return new ServiceClient<News>([described], client).NotificationOf(described).Register(new Toned(), async (toned) =>
            {
                await told.Writer.WriteAsync($"{name} {toned.Word}", Cancelled);
            }).WaitAsync(Patience, Cancelled);
        }
    }

    // the matrix's open row: asked by a serializer, which hides its codecs, each copy is told by its type
    [Fact]
    public async Task The_service_manager_refuses_a_second_copy_asked_for_by_a_serializer()
    {
        await using var client = new Client<MemoryTransportClient>(new MemoryTransportClient());

        INotification<T, T> Asked<T>()
            where T : IMessage<T>, new()
        {
            return client.Services.GetNotification(
                new Bead.Procedure { ServiceId = 2, ProcedureId = 1, ProcedureName = "hear", ServiceRevision = 1 },
                new NotificationDependencies<T, T, T> { Serializer = new Written<T>() });
        }

        // two of one type are taken, each a copy of its own
        Assert.NotSame(Asked<Toned>(), Asked<Toned>());
        Assert.Equal("2/1 is already a notification of other payloads", Assert.Throws<InvalidOperationException>(() =>
        {
            return Asked<Copied>();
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

    // a serializer as an application writes one, over the proto codec
    private sealed class Written<T> : INotificationSerializerClient<T, T, T>
        where T : IMessage<T>, new()
    {
        private readonly IPayloadCodec<T> _codec = ProtoCodecs.Of<T>();

        public ReadOnlyMemory<byte> Encode(T request)
        {
            return _codec.Encode(request);
        }

        public T Decode(ReadOnlyMemory<byte> response)
        {
            return _codec.Decode(response);
        }

        public T DecodeNotification(ReadOnlyMemory<byte> notification)
        {
            return _codec.Decode(notification);
        }
    }
}
