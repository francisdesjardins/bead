using System.Threading.Channels;
using Bead.Codecs.V1;
using Google.Protobuf;
using Google.Protobuf.WellKnownTypes;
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

    // whether a registration of the message `other` holds joins the one of the message `one` holds
    private static async Task<bool> IsJoined<T>(string one, string other)
        where T : IMessage<T>, new()
    {
        await using var transport = new MemoryTransportServer();
        await using var server = new Server<string>(transport);
        await using var client = new Client<MemoryTransportClient>(new MemoryTransportClient());
        var described = Described<T>();
        var served = new ServiceServer<News>([described]);

        served.On(described, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        served.Offer(server);
        await transport.Start();
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = transport, CancellationToken = Cancelled });

        var notification = new ServiceClient<News>([described], client).NotificationOf(described);

        await using var first = await Registering(one);

        try
        {
            await using var second = await Registering(other);

            return true;
        }
        catch (DifferentRequestException)
        {
            return false;
        }

        Task<INotificationRegistration> Registering(string hex)
        {
            var request = ProtoCodecs.Of<T>().Decode(Convert.FromHexString(hex.Replace(" ", "", StringComparison.Ordinal)));

            return notification.Register(request, (_) =>
            {
                return Task.CompletedTask;
            }).WaitAsync(Patience, Cancelled);
        }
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
        await Assert.ThrowsAsync<DifferentRequestException>(() =>
        {
            return second.Register(new Copied { Word = "two" }, (_) =>
            {
                return Task.CompletedTask;
            }).WaitAsync(Patience, Cancelled);
        });
        await using var also = await second.Register(new Copied { Word = "one" }, async (copied) =>
        {
            await heard.Writer.WriteAsync($"second {copied.Word}", Cancelled);
        }).WaitAsync(Patience, Cancelled);

        await served.NotifierOf(described)(new Toned { Word = "news" }).WaitAsync(Patience, Cancelled);
        Assert.Equal(["first news", "second news"], new[]
        {
            await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled),
            await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(Patience, Cancelled),
        });

        asked.Writer.Complete();
        Assert.Equal(["one"], await asked.Reader.ReadAllAsync(Cancelled).ToListAsync(Cancelled));

        // another message, whatever its type, is another payload
        Assert.Equal("2/1 is already a notification of other payloads", Assert.Throws<InvalidOperationException>(() =>
        {
            return new ServiceClient<News>([Described<Alone>()], client);
        }).Message);
    }

    [Fact]
    public async Task Two_client_sides_of_a_request_with_a_map_join_when_it_is_filled_in_two_orders()
    {
        await using var transport = new MemoryTransportServer();
        await using var server = new Server<string>(transport);
        await using var client = new Client<MemoryTransportClient>(new MemoryTransportClient());
        var asked = 0;
        var described = Described<Struct>();
        var served = new ServiceServer<News>([described]);

        served.On(described, (request, response) =>
        {
            Interlocked.Increment(ref asked);

            return response.Answer(request.Payload);
        });
        served.Offer(server);
        await transport.Start();
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = transport, CancellationToken = Cancelled });

        await using var first = await Asking("a", "b", "c");
        await using var second = await Asking("c", "b", "a");

        await Assert.ThrowsAsync<DifferentRequestException>(() =>
        {
            return Asking("a");
        });
        Assert.Equal(1, asked);

        Task<INotificationRegistration> Asking(params string[] names)
        {
            var side = Described<Struct>();
            var given = new Struct();

            foreach (var name in names)
            {
                given.Fields.Add(name, Value.ForString(name));
            }

            return new ServiceClient<News>([side], client).NotificationOf(side).Register(given, (_) =>
            {
                return Task.CompletedTask;
            }).WaitAsync(Patience, Cancelled);
        }
    }

    // Probe of `spec/codecs.proto`: each request read from its bytes, so its maps are filled in their order
    [Theory]
    // a map, then one in a message, in a map's message and in a group
    [InlineData("82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02", "82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01", true)]
    [InlineData("1A 10 82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02", "1A 10 82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01", true)]
    [InlineData("62 15 0A 01 78 12 10 82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02", "62 15 0A 01 78 12 10 82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01", true)]
    [InlineData("6B 82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02 6C", "6B 82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01 6C", true)]
    // each key's value the other's
    [InlineData("82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02", "82 01 05 0A 01 61 10 02 82 01 05 0A 01 62 10 01", false)]
    // a field of its own presence, and a message, left unset or set to what they are by default
    [InlineData("", "70 00", false)]
    [InlineData("", "1A 00", false)]
    // a field its message does not declare
    [InlineData("10 01", "10 01 F8 07 01", false)]
    [InlineData("10 01 F8 07 01", "10 01 F8 07 01", true)]
    public async Task Two_protobuf_requests_are_the_same_when_what_they_write_differs_by_the_order_of_their_maps_alone(string one, string other, bool isSame)
    {
        Assert.Equal(isSame, await IsJoined<Probe>(one, other));
    }

    // a double set in a oneof is written whatever it holds; one of no presence is not at its default, which
    // Google.Protobuf takes -0 for: neither side of a wire can tell those two apart
    [Theory]
    [InlineData("11 00 00 00 00 00 00 F8 7F", "11 00 00 00 00 00 00 F8 7F", true)]
    [InlineData("11 00 00 00 00 00 00 00 80", "11 00 00 00 00 00 00 00 00", false)]
    public async Task Two_doubles_of_two_requests_are_the_same_when_their_bits_are(string one, string other, bool isSame)
    {
        Assert.Equal(isSame, await IsJoined<Value>(one, other));
    }

    [Fact]
    public async Task A_double_of_minus_zero_and_one_of_zero_with_no_presence_are_one_request_where_the_library_writes_neither()
    {
        Assert.True(await IsJoined<DoubleValue>("09 00 00 00 00 00 00 00 80", ""));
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
        // the older cannot write that field, so its request is another
        await Assert.ThrowsAsync<DifferentRequestException>(() =>
        {
            return first.Register(new Toned { Word = "news" }, (_) =>
            {
                return Task.CompletedTask;
            }).WaitAsync(Patience, Cancelled);
        });
        await using var also = await first.Register(new Toned(), async (toned) =>
        {
            await told.Writer.WriteAsync($"first {toned.Word}", Cancelled);
        }, new RegistrationOptions { JoinExisting = true }).WaitAsync(Patience, Cancelled);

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
