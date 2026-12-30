using System.Collections.Concurrent;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;
using System.Threading.Channels;

namespace Bead.Tests;

/// <summary>A broker's server transport (spec 15.18, 15.22): its handles, drawn at the third leg, and the credential it never carries.</summary>
public sealed class BrokerTransportServerTests
{
    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    /// <summary>A pause holds messages in order; pause and resume let a closed handle be.</summary>
    [Theory]
    [InlineData(1)]
    [InlineData(30)]
    public async Task Lets_be_a_pause_and_a_resume_its_router_asks_of_a_connection_gone_its_participant_holding_a_paused_one_in_order(int payloadBytes)
    {
        await using var pair = await BrokerPair.Of();
        await using var client = await pair.Connect();
        var handle = Assert.Single(pair.Opened);
        var log = new ConcurrentQueue<string>();
        var errors = new ConcurrentQueue<Exception>();

        pair.Server.Message += (message, connectionHandle) =>
        {
            Assert.Equal(handle, connectionHandle);
            log.Enqueue($"{message.Bytes.Span[0]} {message.Bytes.Length}");
        };
        pair.Server.Close += (isClean, connectionHandle) =>
        {
            Assert.Equal(handle, connectionHandle);
            log.Enqueue($"closed {isClean}");
        };
        pair.Server.Error += (error, _) =>
        {
            errors.Enqueue(error);
        };
        pair.Server.Pause(handle);

        foreach (var first in new byte[] { 1, 2 })
        {
            var payload = new byte[payloadBytes];
            payload[0] = first;
            await client.Send(new TransportMessage(payload, false));
        }

        await pair.Scheduler.WhenIdle();
        Assert.Empty(log);
        pair.Server.Resume(handle);
        await pair.Scheduler.WhenIdle();
        Assert.Equal([$"1 {payloadBytes}", $"2 {payloadBytes}"], log);

        await client.CloseConnection();
        await pair.Scheduler.WhenIdle();
        pair.Server.Pause(handle);
        pair.Server.Resume(handle);
        await pair.Scheduler.WhenIdle();
        Assert.Empty(pair.Server.Clients);
        Assert.Equal([$"1 {payloadBytes}", $"2 {payloadBytes}", "closed True"], log);
        Assert.Empty(errors);
    }

    [Fact]
    public async Task Gives_the_broker_client_address_to_its_admission_and_resolver_its_request_whole_or_split()
    {
        await using var pair = await BrokerPair.Of();
        await using var server = new Server<string>(pair.Server);
        await using var client = new Client<BrokerTransportClient>(pair.ClientParticipant.Client());
        var procedure = new Procedure { ServiceId = 1, ProcedureId = 1, ProcedureName = "whoAmI", ServiceRevision = 1 };
        var expected = new ClientAddress.Broker("client", TransportTypes.Broker);
        var admitted = new ConcurrentQueue<ClientAddress?>();
        var resolved = new ConcurrentQueue<ClientAddress?>();

        server.Services.GetRequestResolver(procedure, new RequestResolverDependencies<string, string>
        {
            BeforeRequest = new BeforeRequest((request) =>
            {
                admitted.Enqueue(request.ClientAddress);

                return true;
            }),
            Serializer = new Texts(),
        })((request, response) =>
        {
            resolved.Enqueue(request.ClientAddress);

            return response.Answer(request.Payload);
        });
        await client.Transport.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        var request = client.Services.GetRequest(procedure, new RequestDependencies<string, string> { Serializer = new Texts() });

        foreach (var length in new[] { 1, 300_000 })
        {
            var asked = new string('x', length);

            Assert.Equal(asked, await request(asked).WaitAsync(BrokerPair.Patience, Cancelled));
        }

        Assert.Equal([expected, expected], admitted);
        Assert.Equal([expected, expected], resolved);
    }

    [Fact]
    public async Task Draws_a_handle_of_its_adapter_type_for_each_connection_at_its_third_leg_and_gives_none_twice()
    {
        await using var pair = await BrokerPair.Of();
        var peer = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" });
        var heard = Channel.CreateUnbounded<BrokerParcel>();

        peer.Message += (message) =>
        {
            message.Settle();
            heard.Writer.TryWrite(BrokerParcels.Read(message.Payload).Parcel!);
        };
        await peer.Start();
        await peer.Subscribe(["bead", "i", "peer"]);

        async Task<ulong> Accepted(ulong opener)
        {
            await peer.Publish(new BrokerPublication
            {
                Topic = ["bead", "s", "interop"],
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = opener, Sequence = 1, Id = "peer", Incarnation = 7, Bound = 65_536 }),
            });

            var accept = await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(BrokerPair.Patience, Cancelled);

            Assert.Equal((BrokerParcelKinds.Accept, opener), (accept.Kind, accept.Opener));

            return accept.Acceptor;
        }

        async Task Proven((ulong Opener, ulong Acceptor) pairOf)
        {
            await peer.Publish(new BrokerPublication
            {
                Topic = ["bead", "i", "server"],
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Ping, Opener = pairOf.Opener, Acceptor = pairOf.Acceptor, Sequence = 2 }),
            });
            await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(BrokerPair.Patience, Cancelled);
        }

        // * accepted, half-open: nothing told, no handle drawn, until its third leg
        var first = await Accepted(1);

        await pair.Scheduler.WhenIdle();
        Assert.Empty(pair.Opened);
        Assert.Equal((0L, 1L), (pair.Server.Gauges().Counts["connections"], pair.Server.Gauges().Counts["halfOpen"]));

        await Proven((1, first));
        Assert.Equal(["type=BROKER;participant=peer;ordinal=1"], pair.Opened);

        // each its own, by its adapter's type, the peer's id and its rank, never given again
        var second = await Accepted(2);

        await Proven((2, second));
        Assert.True(await pair.Server.CloseConnection("type=BROKER;participant=peer;ordinal=1"));
        Assert.Equal((BrokerParcelKinds.Close, 1000), ((await heard.Reader.ReadAsync(Cancelled).AsTask().WaitAsync(BrokerPair.Patience, Cancelled)) is { } close ? (close.Kind, close.Code) : default));

        var third = await Accepted(3);

        await Proven((3, third));
        Assert.Equal(["type=BROKER;participant=peer;ordinal=1", "type=BROKER;participant=peer;ordinal=2", "type=BROKER;participant=peer;ordinal=3"], pair.Opened);
        Assert.Equal(TransportTypes.Broker, pair.Server.Type);
        Assert.False(pair.Server.IsSecure("type=BROKER;participant=nobody;ordinal=1"));
        Assert.False(await pair.Server.CloseConnection("type=BROKER;participant=peer;ordinal=1"));
        Assert.Equal(
            ["type=BROKER;participant=peer;ordinal=2", "type=BROKER;participant=peer;ordinal=3"],
            pair.Server.Clients.Select((client) =>
            {
                return client.ConnectionHandle;
            }));
        Assert.All(pair.Server.Clients, (client) =>
        {
            Assert.Equal(("peer", 0, TransportTypes.Broker), (client.Address, client.Port, client.Type));
        });

        // its bounds held as it is built
        foreach (var options in new[]
        {
            new BrokerTransportServerOptions { Names = [] },
            new BrokerTransportServerOptions { Names = ["a.b"] },
            new BrokerTransportServerOptions { Names = ["other"], AcceptTimeout = Timeout.InfiniteTimeSpan },
            new BrokerTransportServerOptions { Names = ["other"], MaximumConnections = 0 },
        })
        {
            Assert.ThrowsAny<ArgumentException>(() =>
            {
                return pair.ServerParticipant.Server(options);
            });
        }

        var plain = new BrokerParticipant(pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "plain", Capabilities = BrokerCapabilities.Will }));

        Assert.Equal("a name served in a group needs an adapter that offers groups, and the adapter of plain does not (Parameter 'options')", Assert.Throws<ArgumentException>(() =>
        {
            return plain.Server(new BrokerTransportServerOptions { Names = ["interop"], IsInGroup = true });
        }).Message);
    }

    [Fact]
    public async Task Drops_and_reports_an_OPEN_to_its_name_whose_id_is_no_token_at_its_layout_and_at_one_to_come_naming_nothing_of_its_id_and_answering_nothing()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var peer = await RawPeer.Of((broker, "peer"));
        var reported = new ConcurrentQueue<(string Message, string? ConnectionHandle)>();
        var refusals = new ConcurrentQueue<int>();

        server.Error += (reason, connectionHandle) =>
        {
            reported.Enqueue((reason.Message, connectionHandle));
        };
        server.Refusal += (refusal) =>
        {
            refusals.Enqueue(refusal.Status);
        };
        await server.Start();

        // * each at its layout, then one of a layout to come: none names a connection
        string[] ids = ["", "a.b", "a/b", "+", "#", "a b", new string('A', 65), "\u00e9", "\u0000"];
        var opens = ids
            .Select((id, index) =>
            {
                return (Id: id, Opener: HalfOf(index + 1), Layout: BrokerParcels.Layout);
            })
            .Append(("+", HalfOf(10), (byte)(BrokerParcels.Layout + 1)))
            .ToList();

        foreach (var (id, opener, layout) in opens)
        {
            await peer.Adapter.Publish(new BrokerPublication
            {
                Topic = ["bead", "s", "interop"],
                Payload = BrokerParcels.Encode(new BrokerParcel { Layout = layout, Kind = BrokerParcelKinds.Open, Opener = opener, Sequence = 1, Id = id, Incarnation = 0, Bound = 65_536 }),
            });
        }

        // * then an OPEN of the same peer: its ACCEPT is the first parcel it reads, and a REFUSE tried
        // for an id that is no token would have been refused and reported before it
        await peer.Open(HalfOf(11));
        await BrokerPair.Until(
            () =>
            {
                return !peer.Heard.IsEmpty;
            },
            "its ACCEPT");

        Assert.Equal([BrokerParcelKinds.Accept], KindsOf(peer.Heard));
        Assert.Equal(Enumerable.Repeat(("an OPEN to the name interop does not read, dropped: an id that is no token", (string?)null), opens.Count), reported);
        Assert.Empty(refusals);
        Assert.Equal((0L, 1L), (server.Gauges().Counts["connections"], server.Gauges().Counts["halfOpen"]));
        await peer.Adapter.Stop();
    }

    [Fact]
    public async Task Past_maximumConnections_an_OPEN_takes_the_place_of_the_oldest_half_open_connection_forgotten_with_a_RESET_to_its_inbox_and_is_refused_503_once_every_place_holds_an_open_connection()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], MaximumConnections = 2 });
        var peer = await RawPeer.Of((broker, "peer"));
        var told = new ConcurrentQueue<string>();

        server.Connection += (_) =>
        {
            told.Enqueue("connection");
        };
        server.Close += (_, _) =>
        {
            told.Enqueue("close");
        };
        server.Error += (reason, _) =>
        {
            told.Enqueue(reason.Message);
        };
        server.Refusal += (refusal) =>
        {
            told.Enqueue(string.Create(CultureInfo.InvariantCulture, $"{refusal.Status} {refusal.Reason} {refusal.Address}"));
        };
        await server.Start();

        // * two half-open, the second's third leg come
        var (first, second, third, fourth) = (HalfOf(1), HalfOf(2), HalfOf(3), HalfOf(4));
        var firstAccept = await peer.OpenedAt(first);
        var secondAccept = await peer.OpenedAt(second);

        await peer.Leg(second, (secondAccept.Acceptor, 2));
        await peer.Until(3);

        // * every place held: the third takes the first's, a RESET of its pair before its ACCEPT
        var thirdAccept = await peer.OpenedAt(third, 2);

        Assert.Equal([BrokerParcelKinds.Reset, BrokerParcelKinds.Accept], KindsOf(peer.Heard).Skip(3));
        Assert.Equal((first, firstAccept.Acceptor), (peer.Heard.ElementAt(3).Opener, peer.Heard.ElementAt(3).Acceptor));
        Assert.Equal((1L, 1L), (server.Gauges().Counts["connections"], server.Gauges().Counts["halfOpen"]));

        // ! forgotten: the first's late PING draws nothing, so the second's PONG comes next
        await peer.Leg(first, (firstAccept.Acceptor, 2));
        await peer.Leg(second, (secondAccept.Acceptor, 3));
        await peer.Until(6);

        var pong = peer.Heard.ElementAt(5);

        Assert.Equal((BrokerParcelKinds.Pong, secondAccept.Acceptor, (ulong?)3), (pong.Kind, pong.Acceptor, pong.Answers));

        // * every place open: the fourth refused 503, told
        await peer.Leg(third, (thirdAccept.Acceptor, 2));
        await peer.Open(fourth);
        await peer.Until(8);

        Assert.Equal([BrokerParcelKinds.Pong, BrokerParcelKinds.Refuse], KindsOf(peer.Heard).Skip(6));
        Assert.Equal(503, peer.Heard.ElementAt(7).Status);

        // ! the REFUSE is published before the refusal is told, so the peer can hear it first
        await BrokerPair.Until(
            () =>
            {
                return told.Count == 3;
            },
            "the fourth's refusal told");
        Assert.Equal(["connection", "connection", "503 busy peer"], told);
        Assert.Equal((2L, 0L), (server.Gauges().Counts["connections"], server.Gauges().Counts["halfOpen"]));
        await peer.Adapter.Stop();
    }

    [Fact]
    public async Task Past_maximumConnectionsPerAddress_an_OPEN_takes_the_place_of_its_id_s_oldest_half_open_connection_never_another_id_s()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));

        // * every place held as well at its id's bound: the place its id's bound takes leaves the other
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], MaximumConnections = 3, MaximumConnectionsPerAddress = 2 });
        var peer = await RawPeer.Of((broker, "peer"));
        var other = await RawPeer.Of((broker, "other"));
        var told = new ConcurrentQueue<string>();

        server.Close += (_, _) =>
        {
            told.Enqueue("close");
        };
        server.Error += (reason, _) =>
        {
            told.Enqueue(reason.Message);
        };
        server.Refusal += (refusal) =>
        {
            told.Enqueue(refusal.Status.ToString(CultureInfo.InvariantCulture));
        };
        await server.Start();

        // * the oldest half-open connection is another id's
        var (own, first, second, third) = (HalfOf(1), HalfOf(2), HalfOf(3), HalfOf(4));
        var ownAccept = await other.OpenedAt(own);
        var firstAccept = await peer.OpenedAt(first);
        var secondAccept = await peer.OpenedAt(second);

        // * its id's two places held: the third takes its first's, never the other id's
        await peer.OpenedAt(third, 2);

        Assert.Equal([BrokerParcelKinds.Accept, BrokerParcelKinds.Accept, BrokerParcelKinds.Reset, BrokerParcelKinds.Accept], KindsOf(peer.Heard));
        Assert.Equal((first, firstAccept.Acceptor), (peer.Heard.ElementAt(2).Opener, peer.Heard.ElementAt(2).Acceptor));

        // ! its first forgotten: its late PING draws nothing, so its second's PONG comes next; the
        // other id's connection answers its own
        await peer.Leg(first, (firstAccept.Acceptor, 2));
        await peer.Leg(second, (secondAccept.Acceptor, 2));
        await other.Leg(own, (ownAccept.Acceptor, 2));
        await peer.Until(5);
        await other.Until(2);

        var pong = peer.Heard.ElementAt(4);

        Assert.Equal((BrokerParcelKinds.Pong, secondAccept.Acceptor), (pong.Kind, pong.Acceptor));
        Assert.Equal([BrokerParcelKinds.Accept, BrokerParcelKinds.Pong], KindsOf(other.Heard));
        Assert.Empty(told);
        Assert.Equal((2L, 1L), (server.Gauges().Counts["connections"], server.Gauges().Counts["halfOpen"]));
        await peer.Adapter.Stop();
        await other.Adapter.Stop();
    }

    [Fact]
    public async Task In_a_group_lets_its_name_go_once_it_holds_maximumConnections_open_connections_never_counting_a_half_open_one()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], IsInGroup = true, MaximumConnections = 1 });
        var peer = await RawPeer.Of((broker, "peer"));

        await server.Start();

        // * a half-open connection lets nothing go: the next OPEN reaches its server, takes its place
        var (first, second, third) = (HalfOf(1), HalfOf(2), HalfOf(3));

        await peer.OpenedAt(first);
        Assert.Equal(1L, server.Gauges().Counts["names"]);

        var secondAccept = await peer.OpenedAt(second, 1);

        Assert.Equal([BrokerParcelKinds.Accept, BrokerParcelKinds.Reset, BrokerParcelKinds.Accept], KindsOf(peer.Heard));

        // * its third leg fills it: its name let go, so an OPEN after it finds no subscriber
        await peer.Leg(second, (secondAccept.Acceptor, 2));
        await BrokerPair.Until(
            () =>
            {
                return server.Gauges().Counts["names"] == 0;
            },
            "its name let go");

        Assert.Equal(BrokerPublished.NoSubscriber, await peer.Open(third));
        Assert.Equal((1L, 0L, 0L), (server.Gauges().Counts["connections"], server.Gauges().Counts["halfOpen"], server.Gauges().Counts["names"]));
        await peer.Adapter.Stop();
    }

    [Fact]
    public async Task Reports_a_half_open_connection_it_lost_of_its_own_by_its_opener_s_id_with_no_handle_telling_no_connection()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], MaximumUnsentBytes = 1 });
        var peer = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" });
        var heard = new ConcurrentQueue<(byte Kind, ulong Sequence, int? Code)>();
        var told = new ConcurrentQueue<(string Message, string? ConnectionHandle)>();

        server.Error += (reason, connectionHandle) =>
        {
            told.Enqueue((reason.Message, connectionHandle));
        };
        server.Connection += (connectionHandle) =>
        {
            told.Enqueue(("connection", connectionHandle));
        };
        peer.Message += (message) =>
        {
            var parcel = BrokerParcels.Read(message.Payload).Parcel!;

            heard.Enqueue((parcel.Kind, parcel.Sequence, parcel.Code));
            message.Settle();
        };
        await peer.Start();
        await peer.Subscribe(["bead", "i", "peer"]);
        await server.Start();

        // * its ACCEPT would pass maximumUnsentBytes: the CLOSE that loses it goes alone
        await peer.Publish(new BrokerPublication
        {
            Topic = ["bead", "s", "interop"],
            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = 0x01_00_00_00_00_00_00_01, Sequence = 1, Id = "peer", Incarnation = 0, Bound = 65_536 }),
        });
        await BrokerPair.Until(
            () =>
            {
                return heard.Count == 1 && told.Count == 1;
            },
            "its CLOSE, reported");
        Assert.Equal([(BrokerParcelKinds.Close, 1UL, (int?)4000)], heard);
        Assert.Equal([("a half-open connection of peer is closed with 4000: what waits for its broker would pass maximumUnsentBytes, 1 byte", null)], told);
        Assert.Equal((0L, 0L), (server.Gauges().Counts["connections"], server.Gauges().Counts["halfOpen"]));
    }

    [Fact]
    public async Task Reports_what_a_listener_of_its_events_threw_with_its_connection_s_handle_or_none_for_a_refusal()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], MaximumConnections = 1 });
        await using var ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        await using var first = ada.Client();
        await using var second = ada.Client();
        var told = new ConcurrentQueue<(string Message, string? ConnectionHandle)>();

        server.Connection += (_) =>
        {
            throw new InvalidOperationException("a connection listener threw");
        };
        server.Refusal += (_) =>
        {
            throw new InvalidOperationException("a refusal listener threw");
        };
        server.Error += (reason, connectionHandle) =>
        {
            told.Enqueue((reason.Message, connectionHandle));
        };
        await server.Start();
        await first.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await BrokerPair.Until(
            () =>
            {
                return told.Count == 1;
            },
            "the connection listener's throw reported");

        // * past maximumConnections: refused 503, its listener's throw reported with no handle
        var refused = Assert.IsType<BrokerRefusedException>((await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return second.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        })).InnerException);

        Assert.Equal(("busy", (int?)503), (refused.Refusal.Reason, refused.Refusal.Status));
        await BrokerPair.Until(
            () =>
            {
                return told.Count == 2;
            },
            "the refusal listener's throw reported");
        Assert.Equal([("a connection listener threw", "type=BROKER;participant=ada;ordinal=1"), ("a refusal listener threw", null)], told);
        Assert.Equal(ReadyState.Open, first.ReadyState);
    }

    [Fact]
    public async Task Refuses_to_send_what_is_no_envelope_keeping_the_connection_and_holds_a_connection_secure_as_its_application_says_where_it_says()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], Secure = false });
        await using var ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        await using var client = ada.Client();
        var handles = new ConcurrentQueue<string>();

        server.Connection += handles.Enqueue;
        await server.Start();
        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await BrokerPair.Until(
            () =>
            {
                return handles.Count == 1;
            },
            "the server tells the connection open");

        var handle = handles.Single();

        Assert.Equal("a broker connection carries envelopes, as bytes (Parameter 'message')", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return server.Send(new TransportMessage("text"u8.ToArray(), true), handle);
        })).Message);

        // * both its legs in memory, secure; its application says its own is not, and its ACCEPT so
        Assert.Equal((ReadyState.Open, false, false), (client.ReadyState, server.IsSecure(handle), client.IsSecure));
    }

    [Fact]
    public async Task Carries_no_credential_toward_its_client_and_its_command_presenting_ELSEWHERE_fails_before_it_goes()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = await pair.Connect();
        var handle = Assert.Single(pair.Opened);

        // ! secure, both legs in memory; yet nothing is carried toward a client (spec 15.22)
        Assert.Equal((false, true), (pair.Server.CarriesCredential(handle), pair.Server.IsSecure(handle)));

        var uncarried = CallSession.UncarriedOf(Credential.Elsewhere(), (pair.Server.CarriesCredential(handle), pair.Server.IsSecure(handle)));

        Assert.Equal((ushort)ProtocolCode.DestinationUnreachable, uncarried?.Code);

        // while a client carries any field value toward its server
        Assert.True(client.Carries("Bearer token"));
        Assert.False(client.Carries(" Bearer"));
    }

    [Fact]
    public async Task Starts_once_its_broker_holds_each_name_it_serves_fails_its_start_on_a_name_refused_and_stops_once_it_let_each_go()
    {
        var broker = new MemoryBroker();
        var holding = new HoldingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var participant = new BrokerParticipant(holding);
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop", "echo"] });

        var reported = new ConcurrentQueue<string>();

        server.Error += (reason, connectionHandle) =>
        {
            reported.Enqueue(reason.Message);
        };

        // * its start asks each name at once and waits on each one's SUBACK, the gauge counting none
        // until its broker holds it
        var starting = server.Start();

        await BrokerPair.Until(
            () =>
            {
                return holding.Subscribing.Count == 2;
            },
            "each name asked of its broker");
        Assert.False(starting.IsCompleted);
        Assert.Equal(0, server.Gauges().Counts["names"]);
        holding.Subscribing.Dequeue().SetResult();
        await BrokerPair.Until(
            () =>
            {
                return server.Gauges().Counts["names"] == 1;
            },
            "the first name held");
        Assert.False(starting.IsCompleted);
        holding.Subscribing.Dequeue().SetResult();
        await starting.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(2, server.Gauges().Counts["names"]);

        // * its stop lets each go at once and waits on each one's UNSUBACK, the gauge counting it
        // until its broker let it go
        var stopping = server.Stop();

        await BrokerPair.Until(
            () =>
            {
                return holding.Unsubscribing.Count == 2;
            },
            "each name let go of");
        Assert.False(stopping.IsCompleted);
        Assert.Equal(2, server.Gauges().Counts["names"]);
        holding.Unsubscribing.Dequeue().SetResult();
        await BrokerPair.Until(
            () =>
            {
                return server.Gauges().Counts["names"] == 1;
            },
            "the first name let go");
        Assert.False(stopping.IsCompleted);

        // * one its broker refuses to let go is reported, and held still, and its stop settles all
        // the same
        holding.Unsubscribing.Dequeue().SetException(new IOException("its broker refused to let bead/s/echo go: 0x80"));
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal((ReadyState.Closed, 1L), (server.ReadyState, server.Gauges().Counts["names"]));
        Assert.Equal(["its broker refused to let bead/s/echo go: 0x80"], reported);

        // * at its next start, the name let go and the one its broker holds still are asked anew, a
        // grant of the second telling nothing; a name its broker refuses fails its start as it is
        // refused, and is counted none (spec 15.21)
        var refusing = server.Start();

        await BrokerPair.Until(
            () =>
            {
                return holding.Subscribing.Count == 2;
            },
            "each name asked anew");
        var refused = holding.Subscribing.Dequeue();

        holding.Subscribing.Dequeue().SetResult();
        refused.SetException(new InvalidOperationException("its broker refused bead/s/interop"));
        Assert.Equal("its broker refused bead/s/interop", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return refusing.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        await participant.Scheduler.WhenIdle();
        Assert.Empty(holding.Subscribing);
        Assert.Equal(1, server.Gauges().Counts["names"]);
        Assert.Equal(["echo"], participant.Names);

        // * the failed start asked the let-go of that second name again, the first having none to ask
        Assert.Single(holding.Unsubscribing);
        Assert.Single(reported);

        // its participant's stop lets go of the name its broker holds still
        var leaving = participant.Stop();

        await BrokerPair.Until(
            () =>
            {
                return holding.Unsubscribing.Count == 1;
            },
            "the name held let go of");
        holding.Unsubscribing.Dequeue().SetResult();
        await leaving.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(0, server.Gauges().Counts["names"]);
    }

    // spec 15.21
    [Fact]
    public async Task Reports_a_name_its_broker_refuses_as_it_links_anew_leaves_it_unheld_and_keeps_its_link()
    {
        var broker = new MemoryBroker();
        var inner = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
        var holding = new HoldingAdapter(inner);
        await using var participant = new BrokerParticipant(holding, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.Zero) },
        });
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var reported = new ConcurrentQueue<string>();

        server.Error += (reason, connectionHandle) =>
        {
            reported.Enqueue(reason.Message);
        };

        var starting = server.Start();

        await BrokerPair.Until(
            () =>
            {
                return holding.Subscribing.Count == 1;
            },
            "its name asked of its broker");
        holding.Subscribing.Dequeue().SetResult();
        await starting.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(1, server.Gauges().Counts["names"]);

        // * its link lost: as it links anew, its broker refuses its name
        inner.Lose();
        await BrokerPair.Until(
            () =>
            {
                return holding.Subscribing.Count == 1;
            },
            "its name asked anew as it links anew");
        holding.Subscribing.Dequeue().SetException(new IOException("its broker refused the subscription to bead/s/interop: 0x87"));
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty;
            },
            "its refusal reported");
        Assert.Equal(["the name interop is not served: its broker refused the subscription to bead/s/interop: 0x87"], reported);
        // ! the refusal is reported as its server links anew, before the participant calls its
        // link up, on another thread: wait for the link rather than read it at once
        await BrokerPair.Until(
            () =>
            {
                return participant.IsLinked;
            },
            "its link kept");
        Assert.Equal(0, server.Gauges().Counts["names"]);
    }

    [Fact]
    public async Task Refuses_503_each_OPEN_it_holds_when_its_stop_is_called_as_its_participant_s_link_tells_up_spec_15_21()
    {
        var broker = new MemoryBroker();
        var inner = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
        var calling = new CallingAdapter(inner);
        await using var participant = new BrokerParticipant(calling, new BrokerParticipantOptions
        {
            Heartbeat = Timeout.InfiniteTimeSpan,
            Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.Zero) },
        });
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var peer = await RawPeer.Of((broker, "peer"));
        var refusals = new ConcurrentQueue<int>();
        Task? stopping = null;

        server.Refusal += (refusal) =>
        {
            refusals.Enqueue(refusal.Status);
        };
        await server.Start();

        try
        {
            // * an OPEN held as its participant links anew
            calling.HoldsNames = true;
            inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return calling.Naming == 1;
                },
                "its name asked anew");
            await peer.Open(HalfOf(1));
            await BrokerPair.Until(
                () =>
                {
                    return server.Gauges().Counts["halfOpen"] == 1;
                },
                "its OPEN held");
            Assert.Empty(peer.Heard);

            // * its stop called as its participant's link tells up
            participant.Debug += (debugEvent) =>
            {
                if (debugEvent is { Event: "link", State: "up" })
                {
                    Volatile.Write(ref stopping, Volatile.Read(ref stopping) ?? server.Stop());
                }
            };
            Assert.True(calling.GrantName());
            await BrokerPair.Until(
                () =>
                {
                    return Volatile.Read(ref stopping) is not null;
                },
                "its stop called");
            await Volatile.Read(ref stopping)!.WaitAsync(BrokerPair.Patience, Cancelled);
            await peer.Until(1);
            Assert.Equal([BrokerParcelKinds.Refuse], KindsOf(peer.Heard));
            Assert.Equal(((int?)503, 503), (peer.Heard.Single().Status, refusals.Single()));
        }
        finally
        {
            calling.Unhold();
            await peer.Adapter.Stop();
        }
    }

    [Fact]
    public async Task Serves_its_name_again_in_its_group_once_a_connection_closes_as_its_broker_lets_it_go_and_reports_a_name_its_broker_refuses_to_let_go_or_to_serve_again()
    {
        var broker = new MemoryBroker();
        var holding = new HoldingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var participant = new BrokerParticipant(holding);
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], IsInGroup = true, MaximumConnections = 1 });
        await using var clients = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }));
        var reported = new ConcurrentQueue<string>();
        var closes = new ConcurrentQueue<bool>();

        server.Error += (reason, connectionHandle) =>
        {
            reported.Enqueue(reason.Message);
        };
        server.Close += (isClean, connectionHandle) =>
        {
            closes.Enqueue(isClean);
        };

        var starting = server.Start();

        await BrokerPair.Until(
            () =>
            {
                return holding.Subscribing.Count == 1;
            },
            "its name asked of its broker");
        holding.Subscribing.Dequeue().SetResult();
        await starting.WaitAsync(BrokerPair.Patience, Cancelled);
        await clients.Start();

        // * full at its first connection: its name let go of, counted until its UNSUBACK came
        await using var first = clients.Client();

        await first.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await BrokerPair.Until(
            () =>
            {
                return holding.Unsubscribing.Count == 1;
            },
            "its name let go of as it is full");

        // a connection that closes meanwhile asks nothing of a name its broker still holds, and asks
        // it anew once its broker let it go
        await first.CloseConnection();
        await BrokerPair.Until(
            () =>
            {
                return !closes.IsEmpty;
            },
            "the connection closed");

        // ! its rejoin waits behind the let-go, covered by its scheduler: its idle would wait on it
        await BrokerPair.Drained(participant.Scheduler);
        Assert.Empty(holding.Subscribing);
        holding.Unsubscribing.Dequeue().SetResult();
        await BrokerPair.Until(
            () =>
            {
                return holding.Subscribing.Count == 1;
            },
            "its name asked anew");
        holding.Subscribing.Dequeue().SetResult();
        await BrokerPair.Until(
            () =>
            {
                return server.Gauges().Counts["names"] == 1;
            },
            "its name served again");

        // * one its broker refuses to let go is reported, and held still: its subscription is asked
        // again once it holds fewer, a grant telling nothing (spec 15.18)
        await using var second = clients.Client();

        await second.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await BrokerPair.Until(
            () =>
            {
                return holding.Unsubscribing.Count == 1;
            },
            "its name let go of as it is full again");
        holding.Unsubscribing.Dequeue().SetException(new IOException("its broker refused to let bead/s/interop go: 0x80"));
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty;
            },
            "the refusal reported");
        Assert.Equal(1, server.Gauges().Counts["names"]);
        await second.CloseConnection();
        await BrokerPair.Until(
            () =>
            {
                return closes.Count == 2;
            },
            "the connection closed");
        await BrokerPair.Until(
            () =>
            {
                return holding.Subscribing.Count == 1;
            },
            "its subscription asked again");
        holding.Subscribing.Dequeue().SetResult();
        await participant.Scheduler.WhenIdle();
        Assert.Empty(holding.Subscribing);
        Assert.Equal(1, server.Gauges().Counts["names"]);

        // and one its broker refuses to serve again is reported, and left unheld
        await using var third = clients.Client();

        await third.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await BrokerPair.Until(
            () =>
            {
                return holding.Unsubscribing.Count == 1;
            },
            "its name let go of as it is full a third time");
        holding.Unsubscribing.Dequeue().SetResult();
        await BrokerPair.Until(
            () =>
            {
                return server.Gauges().Counts["names"] == 0;
            },
            "its name let go");
        await third.CloseConnection();
        await BrokerPair.Until(
            () =>
            {
                return holding.Subscribing.Count == 1;
            },
            "its name asked anew once it holds fewer");
        holding.Subscribing.Dequeue().SetException(new IOException("its broker refused the subscription to $share/interop/bead/s/interop: 0x87"));
        await BrokerPair.Until(
            () =>
            {
                return reported.Count == 2;
            },
            "the second refusal reported");
        Assert.Equal(
            [
                "its broker refused to let bead/s/interop go: 0x80",
                "the name interop is not served: its broker refused the subscription to $share/interop/bead/s/interop: 0x87",
            ],
            reported);
        Assert.Equal(0, server.Gauges().Counts["names"]);
    }

    [Fact]
    public async Task A_server_s_transport_that_stops_hands_each_name_s_unsubscription_before_each_CLOSE_of_1001_and_settles_once_its_broker_let_each_go_spec_15_21()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var calling = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" })) { HoldsUnsubscribes = true };
        await using var participant = new BrokerParticipant(calling, new BrokerParticipantOptions { Scheduler = scheduler });
        var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop", "echo"] });
        await using var clients = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }), new BrokerParticipantOptions { Scheduler = scheduler });
        var opened = new ConcurrentQueue<string>();
        var closes = new ConcurrentQueue<bool>();

        server.Connection += opened.Enqueue;
        server.Close += (isClean, connectionHandle) =>
        {
            closes.Enqueue(isClean);
        };
        await server.Start();
        await using var client = clients.Client();
        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await BrokerPair.Until(
            () =>
            {
                return opened.Count == 1;
            },
            "told open");

        var before = calling.Calls.Count;
        var stopping = server.Stop();

        // * in one turn, each name's unsubscription, then each CLOSE of 1001, its close told unclean
        await BrokerPair.Until(
            () =>
            {
                return calling.Unsubscribing == 2;
            },
            "each name let go of");
        await BrokerPair.Until(
            () =>
            {
                return closes.Count == 1;
            },
            "its close told");

        var calls = calling.Calls.Skip(before).Where((call) =>
        {
            return !call.Contains("bead/d/", StringComparison.Ordinal);
        }).ToArray();

        Assert.Equal(["unsubscribe bead/s/echo", "unsubscribe bead/s/interop"], calls.Take(2).Order(StringComparer.Ordinal));
        Assert.Equal(["publish bead/i/client"], calls.Skip(2));
        Assert.Equal([false], closes);

        // * settled once its broker let each go, its participant's link kept
        await scheduler.WhenIdle();
        Assert.False(stopping.IsCompleted, "awaiting its broker's word");
        Assert.Equal(2, server.Gauges().Counts["names"]);
        Assert.True(calling.SettleUnsubscribe());
        await BrokerPair.Until(
            () =>
            {
                return server.Gauges().Counts["names"] == 1;
            },
            "the first let go");
        Assert.False(stopping.IsCompleted, "awaiting its broker's word");
        Assert.True(calling.SettleUnsubscribe());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal((ReadyState.Closed, 0L), (server.ReadyState, server.Gauges().Counts["names"]));
        Assert.True(participant.IsLinked);
    }

    [Fact]
    public async Task Gives_up_its_own_wait_as_it_stops_while_its_participant_links_its_participant_s_link_and_its_sibling_s_start_kept_spec_15_21()
    {
        var calling = new CallingAdapter(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "server" })) { HoldsStart = 0 };
        await using var participant = new BrokerParticipant(calling);
        var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var sibling = participant.Server(new BrokerTransportServerOptions { Names = ["echo"] });
        var starting = server.Start();
        var opening = sibling.Start();

        try
        {
            await BrokerPair.Until(
                () =>
                {
                    return calling.Holding == 1;
                },
                "its adapter starting");
            await server.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
            await AssertOvertaken(starting);
            Assert.Equal(
                (ReadyState.Closed, ReadyState.Connecting, false),
                (server.ReadyState, sibling.ReadyState, participant.IsLinked));

            Assert.True(calling.Release());
            await opening.WaitAsync(BrokerPair.Patience, Cancelled);

            // * how long a name that must not be asked is waited for
            await Task.Delay(Silence, Cancelled);
            Assert.Equal((ReadyState.Closed, ReadyState.Open), (server.ReadyState, sibling.ReadyState));
            Assert.Equal(1, calling.Calls.Count((call) =>
            {
                return call == "start";
            }));
            Assert.DoesNotContain("subscribe bead/s/interop", calling.Calls);
        }
        finally
        {
            // ! a test that fails first would wait on it for good, its participant's dispose awaiting it
            calling.Release();
        }
    }

    [Fact]
    public async Task Lets_go_of_its_names_as_it_stops_while_its_broker_has_them_to_grant_and_settles_once_each_let_go_is_answered_spec_15_21()
    {
        var scheduler = new SerialScheduler();
        var calling = new CallingAdapter(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var participant = new BrokerParticipant(calling, new BrokerParticipantOptions { Scheduler = scheduler });
        var sibling = participant.Server(new BrokerTransportServerOptions { Names = ["echo"] });
        var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var names = new ConcurrentQueue<(string? Name, bool? IsHeld)>();

        participant.Debug += (debugEvent) =>
        {
            if (debugEvent.Event == "names")
            {
                names.Enqueue((debugEvent.Name, debugEvent.IsHeld));
            }
        };
        await sibling.Start();
        calling.HoldsNames = true;
        calling.HoldsUnsubscribes = true;

        try
        {
            var starting = server.Start();

            await BrokerPair.Until(
                () =>
                {
                    return calling.Naming == 1;
                },
                "its name asked");

            var stopping = server.Stop();

            await BrokerPair.Until(
                () =>
                {
                    return calling.Unsubscribing == 1;
                },
                "its name let go");
            await BrokerPair.Drained(scheduler);
            Assert.False(stopping.IsCompleted, "awaiting its broker's word");

            Assert.True(calling.SettleUnsubscribe());
            await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
            await AssertOvertaken(starting);
            Assert.Equal(1, calling.Naming);

            // * its subscription answered once its server stopped: held by none
            Assert.True(calling.GrantName());
            await Task.Delay(Silence, Cancelled);
            Assert.Equal([("echo", true)], names);
            Assert.Equal((ReadyState.Closed, 0L, ReadyState.Open), (server.ReadyState, server.Gauges().Counts["names"], sibling.ReadyState));
            Assert.Equal(1, LetGo());

            // * a let-go answered at once is asked once too
            calling.HoldsUnsubscribes = false;

            var again = server.Start();

            await BrokerPair.Until(
                () =>
                {
                    return calling.Naming == 1;
                },
                "its name asked again");
            await server.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
            await AssertOvertaken(again);
            await BrokerPair.Drained(scheduler);
            Assert.Equal(2, LetGo());
        }
        finally
        {
            calling.Unhold();
        }

        int LetGo()
        {
            return calling.Calls.Count((call) =>
            {
                return call == "unsubscribe bead/s/interop";
            });
        }
    }

    // spec 15.21
    [Fact]
    public async Task Settles_a_dispose_its_participant_s_start_awaits()
    {
        BrokerTransportServer? server = null;
        var disposed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        // * its adapter's start, its application's code, disposes of the server and awaits it
        var calling = new CallingAdapter(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "server" }))
        {
            AtStart = async () =>
            {
                await (server?.DisposeAsync().AsTask() ?? Task.CompletedTask).WaitAsync(BrokerPair.Patience, Cancelled);
                disposed.SetResult();
            },
        };
        await using var participant = new BrokerParticipant(calling);

        server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });

        var starting = server.Start();

        await disposed.Task.WaitAsync(BrokerPair.Patience, Cancelled);
        await AssertOvertaken(starting);
        await BrokerPair.Until(
            () =>
            {
                return participant.IsLinked;
            },
            "its participant linked");
        Assert.Equal(ReadyState.Closed, server.ReadyState);
    }

    // spec 15.16
    [Fact]
    public async Task Gives_its_names_back_as_its_dispose_settles_and_none_at_its_stop()
    {
        var broker = new MemoryBroker();
        var adapter = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var participant = new BrokerParticipant(adapter);
        await using var peer = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }));
        var names = new BrokerTransportServerOptions { Names = ["a"] };
        var unused = participant.Server(names);

        await unused.DisposeAsync();
        var server = participant.Server(names);

        void AssertReserved()
        {
            var refused = Assert.Throws<ArgumentException>(() =>
            {
                return participant.Server(names);
            });
            Assert.Contains("the name a is served already by a server transport of this participant", refused.Message, StringComparison.Ordinal);
        }

        try
        {
            await server.Start();
            await server.Stop();
            AssertReserved();

            adapter.HoldsNames = true;
            var failing = server.Start();
            await BrokerPair.Until(() =>
            {
                return adapter.Naming == 1;
            }, "its name asked");
            Assert.True(adapter.RefuseName(new IOException("the broker refuses")));
            var failed = await Record.ExceptionAsync(async () =>
            {
                await failing.WaitAsync(BrokerPair.Patience, Cancelled);
            });
            Assert.Contains("the broker refuses", failed?.ToString(), StringComparison.Ordinal);
            AssertReserved();

            adapter.HoldsNames = false;
            await server.Start();
            adapter.HoldsUnsubscribes = true;
            var disposing = server.DisposeAsync();
            await BrokerPair.Until(() =>
            {
                return adapter.Unsubscribing == 1;
            }, "its let-go held");
            AssertReserved();

            adapter.HoldsUnsubscribes = false;
            Assert.True(adapter.SettleUnsubscribe());
            await disposing;
            var replacement = participant.Server(names);

            await replacement.Start();
            await using var client = peer.Client();
            await client.Connect(new BrokerTransportClientConnectOptions { Server = "a" });
            Assert.Equal(ReadyState.Open, client.ReadyState);

            await server.DisposeAsync();
            AssertReserved();

            var mark = adapter.Calls.Count;
            await peer.Stop();
            await participant.DisposeAsync();
            await replacement.DisposeAsync();
            Assert.Single(adapter.Calls.Skip(mark), (call) =>
            {
                return call == "unsubscribe bead/s/a";
            });
            var late = participant.Server(names);
            await Assert.ThrowsAsync<ObjectDisposedException>(async () =>
            {
                await late.Start();
            });
            await late.DisposeAsync();
        }
        finally
        {
            adapter.Unhold();
        }
    }

    // spec 15.21
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Asks_a_name_again_once_what_a_disposed_transport_left_under_way_on_it_was_answered_the_let_go_of_a_failed_start_or_a_subscription_its_dispose_met(bool isFailedStart)
    {
        var broker = new MemoryBroker();
        var adapter = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }))
        {
            HoldsNames = true,
            HoldsUnsubscribes = isFailedStart,
        };
        await using var participant = new BrokerParticipant(adapter);
        await using var peer = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }));
        await participant.Start();
        var server = participant.Server(new BrokerTransportServerOptions { Names = isFailedStart ? ["a", "b"] : ["a"] });
        var opening = server.Start();
        try
        {
            await BrokerPair.Until(() =>
            {
                return adapter.Naming == (isFailedStart ? 2 : 1);
            }, "its subscriptions held");
            if (isFailedStart)
            {
                Assert.True(adapter.GrantName());
                await BrokerPair.Delivered(adapter.NameAnswers.First(), participant.Scheduler);
                Assert.True(adapter.RefuseName(new IOException("the broker refuses")));
                var failure = await Record.ExceptionAsync(async () =>
                {
                    await opening.WaitAsync(BrokerPair.Patience, Cancelled);
                });
                Assert.Contains("the broker refuses", failure?.ToString(), StringComparison.Ordinal);
                await BrokerPair.Until(() =>
                {
                    return adapter.Unsubscribing > 0;
                }, "the failed start's let-go held");
            }
            await server.DisposeAsync().AsTask().WaitAsync(BrokerPair.Patience, Cancelled);
            if (!isFailedStart)
            {
                await AssertOvertaken(opening);
            }

            adapter.HoldsNames = false;
            var mark = adapter.Calls.Count;
            var replacement = participant.Server(new BrokerTransportServerOptions { Names = ["a"] });
            var starting = replacement.Start();

            await Task.Delay(TimeSpan.FromMilliseconds(2500), Cancelled);
            Assert.False(starting.IsCompleted);
            Assert.Empty(adapter.Calls.Skip(mark));

            if (isFailedStart)
            {
                while (adapter.SettleUnsubscribe())
                {
                }
            }
            else
            {
                Assert.True(adapter.GrantName());
            }
            adapter.HoldsUnsubscribes = false;
            await starting.WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(ReadyState.Open, replacement.ReadyState);
            Assert.Equal(["subscribe bead/s/a"], adapter.Calls.Skip(mark));
            Assert.Single(adapter.Calls, (call) =>
            {
                return call == "unsubscribe bead/s/a";
            });

            await using var client = peer.Client();
            await client.Connect(new BrokerTransportClientConnectOptions { Server = "a" });
            Assert.Equal(ReadyState.Open, client.ReadyState);
        }
        finally
        {
            adapter.Unhold();
        }
    }

    [Fact]
    public async Task Tells_its_participants_reports_once_it_is_disposed_too_while_no_other_server_transport_of_that_participant_stands()
    {
        var broker = new MemoryBroker();
        var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        var sender = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "sender" });
        var heard = new ConcurrentQueue<string>();

        BrokerTransportServer ServerOf(string name)
        {
            var server = participant.Server(new BrokerTransportServerOptions { Names = [name] });

            server.Error += (_, _) =>
            {
                heard.Enqueue(name);
            };

            return server;
        }

        // a message that is no parcel, which its participant reports
        async Task Reported(int count)
        {
            await sender.Publish(new BrokerPublication { Topic = ["bead", "i", "server"], Payload = new byte[] { 0 } });
            await BrokerPair.Until(() =>
            {
                return heard.Count >= count;
            }, $"report {count}");
        }

        await sender.Start();

        var first = ServerOf("a");

        await first.Start();
        await first.DisposeAsync();
        await Reported(1);

        var second = ServerOf("b");

        await Reported(2);
        await second.DisposeAsync();
        // * a later dispose gives nothing back
        await first.DisposeAsync();
        await Reported(3);
        await participant.DisposeAsync();
        await sender.Stop();

        Assert.Equal(["a", "b", "b"], heard);
    }

    [Theory]
    [InlineData("another stands")]
    [InlineData("another is built")]
    [InlineData("its participant's dispose")]
    public async Task Holds_no_server_transport_disposed_while_another_stands_nor_once_its_participants_dispose_settled(string ends)
    {
        var participant = new BrokerParticipant(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));

        if (ends == "another stands")
        {
            await participant.Server(new BrokerTransportServerOptions { Names = ["b"] }).Start();
        }

        var held = await HeldByADisposedOne(participant);

        if (ends == "another is built")
        {
            await participant.Server(new BrokerTransportServerOptions { Names = ["a"] }).Start();
        }
        else if (ends == "its participant's dispose")
        {
            await participant.DisposeAsync();
        }

        await BrokerPair.Until(() =>
        {
            GC.Collect();
            GC.WaitForPendingFinalizers();

            return !held.IsAlive;
        }, "what its listener holds collected");

        // * the participant referenced to here, a later dispose of it settling with the first
        await participant.DisposeAsync();

        // what a disposed transport's listener holds, reached through that transport alone
        [MethodImpl(MethodImplOptions.NoInlining)]
        static async Task<WeakReference> HeldByADisposedOne(BrokerParticipant participant)
        {
            var pool = new ConcurrentQueue<string>();
            var server = participant.Server(new BrokerTransportServerOptions { Names = ["a"] });

            server.Error += (error, _) =>
            {
                pool.Enqueue(error.Message);
            };
            await server.Start();
            await server.DisposeAsync();

            return new WeakReference(pool);
        }
    }

    // spec 15.16
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Serves_a_name_taken_again_as_its_new_transport_says_alone_or_in_its_group_and_leaves_the_disposed_one_nothing_of_it(bool startsInGroup)
    {
        var broker = new MemoryBroker();
        var adapter = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var participant = new BrokerParticipant(adapter);
        var reports = new ConcurrentQueue<int>();

        for (var round = 0; round < 6; round += 1)
        {
            var ordinal = round;
            var server = participant.Server(new BrokerTransportServerOptions { Names = ["a"], IsInGroup = round % 2 == 0 ? startsInGroup : !startsInGroup });
            server.Error += (_, _) =>
            {
                reports.Enqueue(ordinal);
            };
            await server.Start();
            Assert.Equal(1, server.Gauges().Counts["names"]);
            if (round < 5)
            {
                await server.DisposeAsync();
                Assert.Equal(0, server.Gauges().Counts["names"]);
            }
        }

        Assert.Equal(startsInGroup ? new string?[] { "a", null } : new string?[] { null, "a" }, adapter.NameSubscriptions.Take(2).Select((subscription) =>
        {
            return subscription.Group;
        }));
        var raw = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "raw" });
        await raw.Start();
        try
        {
            await raw.Publish(new BrokerPublication { Topic = ["bead", "s", "a"], Payload = new byte[] { 0 } });
            await BrokerPair.Until(() =>
            {
                return !reports.IsEmpty;
            }, "the report came");
            Assert.Equal([5], reports);
        }
        finally
        {
            await raw.Stop();
        }
    }

    // spec 15.21
    [Theory]
    [InlineData("disposed")]
    [InlineData("stopped")]
    [InlineData("unstarted")]
    public async Task Drops_an_OPEN_to_a_name_its_broker_did_not_let_go_once_its_transport_is_disposed_or_stopped_or_another_was_built_and_never_started_and_asks_that_let_go_again(string state)
    {
        var broker = new MemoryBroker();
        var adapter = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var receiving = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "other" })) { AcceptGate = gate.Task };
        await using var participant = new BrokerParticipant(adapter);
        await using var other = new BrokerParticipant(receiving);
        await using var peer = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }));
        var options = new BrokerTransportServerOptions { Names = ["a"] };
        var first = participant.Server(options);
        var second = other.Server(options);
        var reports = new ConcurrentQueue<string>();
        var offTopic = new ConcurrentQueue<string>();
        var refused = new ConcurrentQueue<int>();

        participant.Error += (error) =>
        {
            reports.Enqueue(error.Message);
        };
        participant.Debug += (trace) =>
        {
            if (trace.Verdict == ParcelVerdict.OffTopic && trace.Topic is { } topic)
            {
                offTopic.Enqueue(string.Join('/', topic));
            }
        };
        first.Refusal += (refusal) =>
        {
            refused.Enqueue(refusal.Status);
        };
        int Asked()
        {
            return adapter.Calls.Count((call) =>
            {
                return call == "unsubscribe bead/s/a";
            });
        }

        try
        {
            await first.Start();
            adapter.NameLetGoFailure = new IOException("the broker refuses");
            if (state == "stopped")
            {
                await first.Stop();
            }
            else
            {
                await first.DisposeAsync();
            }
            if (state == "unstarted")
            {
                var unstarted = participant.Server(options);
                unstarted.Refusal += (refusal) =>
                {
                    refused.Enqueue(refusal.Status);
                };
            }

            await second.Start();
            await using var client = peer.Client();
            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "a", Timeout = TimeSpan.FromMilliseconds(2500) });

            await BrokerPair.Until(() =>
            {
                return Asked() == 2;
            }, "the name was let go of again");
            gate.TrySetResult();
            await connecting.WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(ReadyState.Open, client.ReadyState);
            await other.DisposeAsync();

            await using var lonely = peer.Client();
            var timedOut = await Assert.ThrowsAsync<TimeoutException>(() =>
            {
                return lonely.Connect(new BrokerTransportClientConnectOptions { Server = "a", Timeout = TimeSpan.FromMilliseconds(2500) });
            });

            Assert.Equal("timed out after 2500ms", timedOut.Message);
            Assert.Equal(3, Asked());
            Assert.Equal(["the broker refuses"], reports);
            Assert.Empty(refused);
            if (state == "disposed")
            {
                Assert.Equal(["bead/s/a", "bead/s/a"], offTopic);
            }
            else
            {
                Assert.Empty(offTopic);
            }

            await participant.Stop();
            Assert.Equal(4, Asked());
        }
        finally
        {
            gate.TrySetResult();
        }
    }

    // spec 15.21
    [Theory]
    [InlineData(true, true)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(false, false)]
    public async Task Lets_go_again_of_a_name_its_broker_holds_otherwise_before_it_asks_it_alone_or_in_its_group_and_fails_its_start_where_its_broker_does_not(bool startsInGroup, bool isAgainRefused)
    {
        var broker = new MemoryBroker();
        var adapter = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var participant = new BrokerParticipant(adapter);
        var first = participant.Server(new BrokerTransportServerOptions { Names = ["a"], IsInGroup = startsInGroup });

        await first.Start();
        var refusal = new IOException("the broker refuses");
        adapter.NameLetGoFailure = refusal;
        await first.DisposeAsync();
        var replacement = participant.Server(new BrokerTransportServerOptions { Names = ["a"], IsInGroup = !startsInGroup });

        if (isAgainRefused)
        {
            var held = startsInGroup ? "in its group" : "alone";
            var failed = await Record.ExceptionAsync(async () =>
            {
                await replacement.Start();
            });
            Assert.Contains($"the name a is still held {held}, its let-go having failed", failed?.ToString(), StringComparison.Ordinal);
            Assert.Single(adapter.NameSubscriptions);
            await participant.Stop();
            await participant.Start();
        }
        else
        {
            adapter.NameLetGoFailure = null;
        }

        await replacement.Start();
        Assert.Equal(ReadyState.Open, replacement.ReadyState);
        Assert.Equal(startsInGroup ? null : "a", adapter.NameSubscriptions.Last().Group);
        Assert.Equal(["unsubscribe bead/s/a", "subscribe bead/s/a"], adapter.Calls.Where((call) =>
        {
            return call.EndsWith("bead/s/a", StringComparison.Ordinal);
        }).TakeLast(2));
        adapter.NameLetGoFailure = null;
    }

    // a start its server's stop or dispose met
    private static async Task AssertOvertaken(Task starting)
    {
        Assert.Equal("the transport server stopped as it started", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
    }

    // spec 15.21
    [Fact]
    public async Task Refuses_its_start_once_its_participant_is_disposed_its_state_kept()
    {
        var broker = new MemoryBroker();
        var calling = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        await using var participant = new BrokerParticipant(calling);
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });

        await participant.DisposeAsync();

        // * its application's misuse, refused before anything moves
        Assert.Equal("the participant ada is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return server.Start();
        })).Message);
        Assert.Equal(ReadyState.Uninitialized, server.ReadyState);
        Assert.Equal(["stop"], calling.Calls);
    }

    // an adapter that holds each subscription and unsubscription of a server's name until the test
    // settles it, and its stop until `Stopping` settles where it is given, runs `AtLetGo` once as the
    // first unsubscription is called, and passes every other call on
    private sealed class HoldingAdapter(MemoryBrokerAdapter inner) : IBrokerAdapter
    {
        // each with its name for state
        public Queue<TaskCompletionSource> Subscribing { get; } = new();

        public Queue<TaskCompletionSource> Unsubscribing { get; } = new();

        public TaskCompletionSource? Stopping { get; set; }

        public Action? AtLetGo { get; set; }

        public event Action<BrokerMessage>? Message
        {
            add
            {
                inner.Message += value;
            }

            remove
            {
                inner.Message -= value;
            }
        }

        public event Action<BrokerDown>? Down
        {
            add
            {
                inner.Down += value;
            }

            remove
            {
                inner.Down -= value;
            }
        }

        public string Type
        {
            get
            {
                return inner.Type;
            }
        }

        public string Id
        {
            get
            {
                return inner.Id;
            }
        }

        public BrokerCapabilities Capabilities
        {
            get
            {
                return inner.Capabilities;
            }
        }

        public BrokerDelivery Delivery
        {
            get
            {
                return inner.Delivery;
            }
        }

        public bool IsSecure
        {
            get
            {
                return inner.IsSecure;
            }
        }

        public long ReceiveBound(IReadOnlyList<string> topic)
        {
            return inner.ReceiveBound(topic);
        }

        public Task Start(BrokerStart? start = null)
        {
            return inner.Start(start);
        }

        public async Task Subscribe(IReadOnlyList<string> topic, BrokerSubscription? subscription = null)
        {
            if (topic is [_, "s", _])
            {
                var held = new TaskCompletionSource(topic[2], TaskCreationOptions.RunContinuationsAsynchronously);

                lock (Subscribing)
                {
                    Subscribing.Enqueue(held);
                }

                await held.Task;
            }

            await inner.Subscribe(topic, subscription);
        }

        public async Task Unsubscribe(IReadOnlyList<string> topic)
        {
            if (topic is [_, "s", _])
            {
                var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var first = AtLetGo;

                AtLetGo = null;
                first?.Invoke();

                lock (Unsubscribing)
                {
                    Unsubscribing.Enqueue(held);
                }

                await held.Task;
            }

            await inner.Unsubscribe(topic);
        }

        public Task<BrokerPublished> Publish(BrokerPublication publication)
        {
            return inner.Publish(publication);
        }

        public long MaximumPayloadBytes(IReadOnlyList<string> topic)
        {
            return inner.MaximumPayloadBytes(topic);
        }

        public async Task Stop()
        {
            if (Stopping is { } held)
            {
                await held.Task;
            }

            await inner.Stop();
        }
    }

    [Fact]
    public async Task Asks_its_broker_for_no_name_again_once_its_stop_let_them_go_though_its_CLOSEs_bring_its_full_group_back_under_maximumConnections_spec_15_18_15_21()
    {
        var broker = new MemoryBroker();
        var holding = new HoldingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        var participant = new BrokerParticipant(holding);
        var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], IsInGroup = true, MaximumConnections = 1 });
        await using var clients = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }));
        var starting = server.Start();

        await Held((holding.Subscribing, 1));
        holding.Subscribing.Dequeue().SetResult();
        await starting.WaitAsync(BrokerPair.Patience, Cancelled);
        await clients.Start();
        await using var client = clients.Client();
        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        // * its full group's let-go answered before the stop: one still held would keep back a name
        // asked again, and hide it
        await Held((holding.Unsubscribing, 1));
        holding.Unsubscribing.Dequeue().SetResult();
        await BrokerPair.Until(
            () =>
            {
                return participant.Names.Count == 0;
            },
            "its name let go as it is full");

        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        holding.Stopping = held;

        var stopping = participant.Stop();

        await Task.Delay(Silence, Cancelled);

        var during = (holding.Subscribing.Count, server.Gauges().Counts["connections"], stopping.IsCompleted);

        // * its stop let go on before that is judged: held, it would hold the test's own end
        holding.Stopping = null;
        held.SetResult();
        Assert.Equal((0, 0L, false), during);
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);

        // * asked once at its next link
        var next = participant.Start();

        await Held((holding.Subscribing, 1));
        holding.Subscribing.Dequeue().SetResult();
        await next.WaitAsync(BrokerPair.Patience, Cancelled);
        await Task.Delay(Silence, Cancelled);
        Assert.Empty(holding.Subscribing);
        Assert.Equal(["interop"], participant.Names);
        await Disposed((holding, participant));
    }

    [Fact]
    public async Task Fails_its_start_at_the_first_name_refused_another_s_answer_still_awaited_and_lets_go_of_each_name_granted_it_before_or_after_spec_15_21()
    {
        foreach (var isGrantedBefore in new[] { false, true })
        {
            var broker = new MemoryBroker();
            var holding = new HoldingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
            var participant = new BrokerParticipant(holding);
            var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop", "admin"] });
            var told = new ConcurrentQueue<string>();

            participant.Debug += (debugEvent) =>
            {
                if (debugEvent.Event == "names")
                {
                    told.Enqueue($"{debugEvent.Name} {(debugEvent.IsHeld == true ? "held" : "let go")}");
                }
            };

            // * linked first, so that its names are told as they are held and let go
            await participant.Start();

            var starting = server.Start();

            await Held((holding.Subscribing, 2));

            var granted = holding.Subscribing.Dequeue();

            if (isGrantedBefore)
            {
                granted.SetResult();
                await BrokerPair.Until(
                    () =>
                    {
                        return server.Gauges().Counts["names"] == 1;
                    },
                    "the first name held");
            }

            holding.Subscribing.Dequeue().SetException(new IOException(Refused));
            Assert.Equal(Refused, (await Assert.ThrowsAsync<IOException>(() =>
            {
                return starting.WaitAsync(BrokerPair.Patience, Cancelled);
            })).Message);

            // * the first name's let-go asked, whether or not its broker granted it yet; a name it
            // refused has none to ask
            await Held((holding.Unsubscribing, 1));

            if (!isGrantedBefore)
            {
                granted.SetResult();
            }

            await Task.Delay(Silence, Cancelled);
            Assert.Single(holding.Unsubscribing);
            Assert.Equal(isGrantedBefore ? ["interop"] : [], participant.Names);

            holding.Unsubscribing.Dequeue().SetResult();
            await BrokerPair.Until(
                () =>
                {
                    return participant.Names.Count == 0;
                },
                "the first name let go");
            await participant.Scheduler.WhenIdle();
            Assert.Equal(isGrantedBefore ? ["interop held", "interop let go"] : [], told);
            Assert.Equal((0L, true), (server.Gauges().Counts["names"], participant.IsLinked));

            // * its broker holds nothing for it: an OPEN to that name finds no subscriber
            var peer = await RawPeer.Of((broker, "peer"));

            Assert.Equal(BrokerPublished.NoSubscriber, await peer.Open(HalfOf(1)));
            await peer.Adapter.Stop();
            await Disposed((holding, participant));
        }
    }

    [Fact]
    public async Task Fails_a_server_s_start_at_its_name_s_refusal_as_another_server_s_name_awaits_its_answer_both_asked_at_once_spec_15_21()
    {
        foreach (var isLinkedBefore in new[] { false, true })
        {
            var holding = new HoldingAdapter(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
            var scheduler = new SerialScheduler();
            var participant = new BrokerParticipant(holding, new BrokerParticipantOptions { Scheduler = scheduler });
            var orders = participant.Server(new BrokerTransportServerOptions { Names = ["orders"] });
            var admin = participant.Server(new BrokerTransportServerOptions { Names = ["admin"] });

            if (isLinkedBefore)
            {
                await participant.Start();
            }

            // ! both begun from one turn: begun from here, the first could ask its name, its attempt
            // made without the second's, which is then asked once that one is answered
            var (first, second) = await scheduler.Run(() =>
            {
                return Task.FromResult((orders.Start(), admin.Start()));
            });

            // * both asked before any answer
            await Held((holding.Subscribing, 2));

            // * no order holds between the names of starts that joined one link (spec 15.21)
            var held = new[] { holding.Subscribing.Dequeue(), holding.Subscribing.Dequeue() };
            var awaited = held.Single((one) =>
            {
                return one.Task.AsyncState is "orders";
            });

            held.Single((one) =>
            {
                return one.Task.AsyncState is "admin";
            }).SetException(new IOException(Refused));
            Assert.Equal(Refused, (await Assert.ThrowsAsync<IOException>(() =>
            {
                return second.WaitAsync(BrokerPair.Patience, Cancelled);
            })).Message);

            // * the refusal is its own start's alone: the link stays up, and the other server starts
            // once its name is granted (spec 15.21)
            Assert.False(first.IsCompleted);
            awaited.SetResult();
            await first.WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.True(participant.IsLinked);
            Assert.Equal(["orders"], participant.Names);

            await Disposed((holding, participant));
        }
    }

    [Fact]
    public async Task Wants_no_name_from_the_turn_its_failed_start_lets_them_go_in_though_its_participant_links_anew_right_behind_it_spec_15_21()
    {
        var holding = new HoldingAdapter(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        var participant = new BrokerParticipant(holding);
        var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop", "admin"] });

        await participant.Start();

        Task? relinked = null;

        holding.AtLetGo = () =>
        {
            relinked = server.Relink();
        };

        var starting = server.Start();

        await Held((holding.Subscribing, 2));

        var granted = holding.Subscribing.Dequeue();

        holding.Subscribing.Dequeue().SetException(new IOException(Refused));
        Assert.Equal(Refused, (await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        granted.SetResult();
        await Held((holding.Unsubscribing, 1));
        holding.Unsubscribing.Dequeue().SetResult();
        await Task.Delay(Silence, Cancelled);
        Assert.NotNull(relinked);
        Assert.Empty(holding.Subscribing);
        Assert.Empty(participant.Names);

        // * its next start asks them both
        var next = server.Start();

        await Held((holding.Subscribing, 2));

        while (holding.Subscribing.TryDequeue(out var asked))
        {
            asked.SetResult();
        }

        await next.WaitAsync(BrokerPair.Patience, Cancelled);
        await Disposed((holding, participant));
    }

    // spec 15.18
    [Fact]
    public async Task Refuses_503_an_OPEN_to_a_name_its_broker_granted_while_its_server_s_start_awaits_another_spec_15_18()
    {
        var broker = new MemoryBroker();
        var holding = new HoldingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        var participant = new BrokerParticipant(holding);
        var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop", "admin"] });
        var peer = await RawPeer.Of((broker, "peer"));
        var refusals = new ConcurrentQueue<int>();

        server.Refusal += (refusal) =>
        {
            refusals.Enqueue(refusal.Status);
        };
        await participant.Start();

        var starting = server.Start();

        await Held((holding.Subscribing, 2));
        holding.Subscribing.Dequeue().SetResult();
        await BrokerPair.Until(
            () =>
            {
                return participant.Names.Count == 1;
            },
            "the first name held");
        await peer.Open(HalfOf(1));
        await peer.Until(1);

        var refuse = Assert.Single(peer.Heard);

        Assert.Equal((BrokerParcelKinds.Refuse, (int?)503), (refuse.Kind, refuse.Status));
        await BrokerPair.Until(
            () =>
            {
                return refusals.Count == 1;
            },
            "the refusal told");
        Assert.Equal((503, false), (refusals.First(), starting.IsCompleted));

        // * once its start settled, the next OPEN is taken
        holding.Subscribing.Dequeue().SetResult();
        await starting.WaitAsync(BrokerPair.Patience, Cancelled);
        await peer.OpenedAt(HalfOf(2), 1);
        await peer.Adapter.Stop();
        await Disposed((holding, participant));
    }

    private const string Refused = "its broker refused bead/s/admin: 0x87";

    // what shows that nothing happens: past the 2 seconds of spec 15.12 and every platform's check
    private static readonly TimeSpan Silence = TimeSpan.FromSeconds(3);

    // until its adapter holds `Count` of what `Held` holds
    private static Task Held((Queue<TaskCompletionSource> Held, int Count) held)
    {
        return BrokerPair.Until(
            () =>
            {
                lock (held.Held)
                {
                    return held.Held.Count == held.Count;
                }
            },
            string.Create(CultureInfo.InvariantCulture, $"{held.Count} held"));
    }

    // its participant disposed, each let-go its stop asks answered as it comes
    private static async Task Disposed((HoldingAdapter Holding, BrokerParticipant Participant) ending)
    {
        var disposing = ending.Participant.DisposeAsync().AsTask();

        await BrokerPair.Until(
            () =>
            {
                lock (ending.Holding.Unsubscribing)
                {
                    while (ending.Holding.Unsubscribing.TryDequeue(out var held))
                    {
                        held.TrySetResult();
                    }
                }

                return disposing.IsCompleted;
            },
            "disposed");
        await disposing;
    }

    // decision 0003
    [Fact]
    public async Task Refuses_a_start_once_disposed_its_state_kept_and_disposes_once_stopping_it_first()
    {
        var broker = new MemoryBroker();
        var calling = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        await using var participant = new BrokerParticipant(calling);
        var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });

        await server.Start();

        // * two disposes: its name let go once, its participant's link kept
        await Task.WhenAll(server.DisposeAsync().AsTask(), server.DisposeAsync().AsTask());
        Assert.Equal(ReadyState.Closed, server.ReadyState);
        Assert.Equal(["start", "subscribe bead/i/ada", "subscribe bead/s/interop", "unsubscribe bead/s/interop"], calling.Calls);
        Assert.True(participant.IsLinked);

        // * a start after it: its application's misuse, its state kept, nothing asked of its adapter
        Assert.Equal("the transport server is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return server.Start();
        })).Message);
        Assert.Equal(ReadyState.Closed, server.ReadyState);
        Assert.Equal(4, calling.Calls.Count);
    }

    // the procedures its connections take (spec 9.11, 9.12, 15.18)

    // a server's transport serving alpha and beta on the pair's server participant, given the
    // procedures of options, started, and a client of the pair's connected to each name, with the
    // handle the server drew for it
    private static async Task<(BrokerTransportServer Server, Dictionary<string, string> Handles)> ServedByNameOf(BrokerPair pair, BrokerTransportServerOptions options)
    {
        var server = pair.ServerParticipant.Server(options with { Names = ["alpha", "beta"] });
        var opened = new ConcurrentQueue<string>();
        var handles = new Dictionary<string, string>(StringComparer.Ordinal);

        server.Connection += opened.Enqueue;
        await server.Start();

        foreach (var name in new[] { "alpha", "beta" })
        {
            var before = opened.Count;
            var client = pair.ClientParticipant.Client();

            await client.Connect(new BrokerTransportClientConnectOptions { Server = name, CancellationToken = Cancelled });
            await BrokerPair.Until(
                () =>
                {
                    return opened.Count > before;
                },
                "the server tells the connection open");
            handles[name] = opened.Last();
        }

        return (server, handles);
    }

    // spec 9.11, 15.18: the twin of "a broker's server transport takes the procedures it is given on
    // every name it serves"
    [Fact]
    public async Task A_broker_s_server_transport_takes_the_procedures_it_is_given_on_every_name_it_serves()
    {
        await using var pair = await BrokerPair.Of();
        var (server, handles) = await ServedByNameOf(pair, new BrokerTransportServerOptions { Names = ["unused"], Procedures = [new ProcedureAddress(1, 1), new ProcedureAddress(1, 2)] });
        ProcedureAddress[] asked = [new(1, 1), new(1, 2), new(1, 3)];

        await using var _ = server;

        Assert.True(server.NamesProcedures());

        foreach (var name in new[] { "alpha", "beta" })
        {
            Assert.Equal([true, true, false], asked.Select((address) =>
            {
                return server.TakesProcedure(handles[name], address);
            }));
        }

        // * a handle it does not hold takes none
        Assert.False(server.TakesProcedure("type=BROKER;participant=nobody;ordinal=9", new ProcedureAddress(1, 1)));

        // given none, it names none, and each of its connections takes every procedure
        Assert.False(pair.Server.NamesProcedures());
    }

    // spec 9.11, 15.18: the twin of "a broker's server transport takes a name's own procedures on a
    // connection its OPEN reached by that name"
    [Fact]
    public async Task A_broker_s_server_transport_takes_a_name_s_own_procedures_on_a_connection_its_OPEN_reached_by_that_name()
    {
        await using var pair = await BrokerPair.Of();
        ProcedureAddress[] asked = [new(1, 1), new(2, 1)];

        IEnumerable<bool> Takes(BrokerTransportServer server, string handle)
        {
            return asked.Select((address) =>
            {
                return server.TakesProcedure(handle, address);
            });
        }

        var (server, handles) = await ServedByNameOf(pair, new BrokerTransportServerOptions
        {
            Names = ["unused"],
            Procedures = [new ProcedureAddress(1, 1)],
            ProceduresByName = new Dictionary<string, IReadOnlyCollection<ProcedureAddress>> { ["beta"] = [new ProcedureAddress(2, 1)] },
        });

        // * a name without its own takes those given every name; one with its own, them in their place
        Assert.Equal([true, false], Takes(server, handles["alpha"]));
        Assert.Equal([false, true], Takes(server, handles["beta"]));
        await server.DisposeAsync();

        // a name's own, none given for every name: the other names take every procedure
        await using var other = await BrokerPair.Of();
        var (only, onlyHandles) = await ServedByNameOf(other, new BrokerTransportServerOptions
        {
            Names = ["unused"],
            ProceduresByName = new Dictionary<string, IReadOnlyCollection<ProcedureAddress>> { ["alpha"] = [] },
        });

        await using var _ = only;

        Assert.True(only.NamesProcedures());
        Assert.Equal([false, false], Takes(only, onlyHandles["alpha"]));
        Assert.Equal([true, true], Takes(only, onlyHandles["beta"]));
    }

    // spec 9.12: the twin of "refuses procedures given for a name it does not serve, as the
    // transport is built (spec 9.12)"
    [Fact]
    public async Task Refuses_procedures_given_for_a_name_it_does_not_serve_as_the_transport_is_built()
    {
        await using var pair = await BrokerPair.Of();

        Assert.Equal(
            "a broker's server transport takes procedures for gamma, a name it does not serve (spec 9.12) (Parameter 'options')",
            Assert.Throws<ArgumentException>(() =>
            {
                return pair.ServerParticipant.Server(new BrokerTransportServerOptions
                {
                    Names = ["alpha"],
                    ProceduresByName = new Dictionary<string, IReadOnlyCollection<ProcedureAddress>> { ["gamma"] = [new ProcedureAddress(1, 1)] },
                });
            }).Message);

        // an address out of its range, for every name or for one, refused as a declaration's is
        foreach (var (options, said) in new[]
        {
            (new BrokerTransportServerOptions { Names = ["alpha"], Procedures = [new ProcedureAddress(0, 1)] }, "0/1"),
            (new BrokerTransportServerOptions { Names = ["alpha"], ProceduresByName = new Dictionary<string, IReadOnlyCollection<ProcedureAddress>> { ["alpha"] = [new ProcedureAddress(1, 0)] } }, "1/0"),
        })
        {
            Assert.Equal(
                $"a broker's server transport takes {said}, out of its range: a service and a procedure are from 1 to 65535, service 0 the protocol's (spec 9.12, 16.2, 16.3) (Parameter 'options')",
                Assert.Throws<ArgumentException>(() =>
                {
                    return pair.ServerParticipant.Server(options);
                }).Message);
        }

        // a name it serves takes its own, none of the names refused before reserved
        await using var served = pair.ServerParticipant.Server(new BrokerTransportServerOptions
        {
            Names = ["alpha"],
            ProceduresByName = new Dictionary<string, IReadOnlyCollection<ProcedureAddress>> { ["alpha"] = [new ProcedureAddress(1, 1)] },
        });

        Assert.True(served.NamesProcedures());
    }

    // an opener's half, its last byte `index`
    private static ulong HalfOf(int index)
    {
        return 0xB0_00_00_00_00_00_00_00UL + (uint)index;
    }

    private static byte[] KindsOf(IEnumerable<BrokerParcel> parcels)
    {
        return [.. parcels.Select((parcel) =>
        {
            return parcel.Kind;
        })];
    }

    // a peer of the test's own over a broker, its inbox subscribed: the parcels it reads, in their
    // order; an OPEN of its half to the name interop; the ACCEPT that answers one; and a PING naming
    // both halves, its third leg or a later one
    private sealed class RawPeer
    {
        private readonly string _id;

        private RawPeer((MemoryBrokerAdapter Adapter, string Id) peer)
        {
            Adapter = peer.Adapter;
            _id = peer.Id;
        }

        public MemoryBrokerAdapter Adapter { get; }

        public ConcurrentQueue<BrokerParcel> Heard { get; } = new();

        public static async Task<RawPeer> Of((MemoryBroker Broker, string Id) peer)
        {
            var raw = new RawPeer((peer.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = peer.Id }), peer.Id));

            raw.Adapter.Message += (message) =>
            {
                if (BrokerParcels.Read(message.Payload).Parcel is { } parcel)
                {
                    raw.Heard.Enqueue(parcel);
                }

                message.Settle();
            };
            await raw.Adapter.Start();
            await raw.Adapter.Subscribe(["bead", "i", peer.Id]);

            return raw;
        }

        public Task<BrokerPublished> Open(ulong opener)
        {
            return Adapter.Publish(new BrokerPublication
            {
                Topic = ["bead", "s", "interop"],
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = opener, Sequence = 1, Id = _id, Incarnation = 0, Bound = 65_536 }),
            });
        }

        // the ACCEPT that answers an OPEN of `opener`, read after `after` parcels of its own
        public async Task<BrokerParcel> OpenedAt(ulong opener, int after = 0)
        {
            bool IsAcceptOf(BrokerParcel parcel)
            {
                return parcel.Kind == BrokerParcelKinds.Accept && parcel.Opener == opener;
            }

            await Open(opener);
            await BrokerPair.Until(
                () =>
                {
                    return Heard.Skip(after).Any(IsAcceptOf);
                },
                "its ACCEPT");

            return Heard.First(IsAcceptOf);
        }

        public Task<BrokerPublished> Leg(ulong opener, (ulong Acceptor, ulong Sequence) leg)
        {
            return Adapter.Publish(new BrokerPublication
            {
                Topic = ["bead", "i", "server"],
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Ping, Opener = opener, Acceptor = leg.Acceptor, Sequence = leg.Sequence }),
            });
        }

        // until it read `count` parcels
        public Task Until(int count)
        {
            return BrokerPair.Until(
                () =>
                {
                    return Heard.Count == count;
                },
                string.Create(CultureInfo.InvariantCulture, $"{count} parcels read"));
        }
    }

    // text, in UTF-8, either way
    private sealed class Texts : IRequestSerializerServer<string, string>, IRequestSerializerClient<string, string>
    {
        public string Decode(ReadOnlyMemory<byte> request)
        {
            return Encoding.UTF8.GetString(request.Span);
        }

        public ReadOnlyMemory<byte> Encode(string response)
        {
            return Encoding.UTF8.GetBytes(response);
        }
    }
}
