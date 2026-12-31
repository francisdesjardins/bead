using System.Collections.Concurrent;
using System.Globalization;

namespace Bead.Tests;

/// <summary>
/// A broker's participant (spec 15.16, 15.19, 15.21): its link, its inbox, its incarnation, its
/// halves; its connections closed as its link goes down and its peers reset as it connects anew; a
/// GONE's; its acknowledgements; and the delivery it requires of its adapter.
/// </summary>
public sealed class BrokerParticipantTests
{
    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    [Fact]
    public async Task Subscribes_its_inbox_before_anything_goes_takes_its_id_from_its_adapter_and_draws_its_incarnation_and_each_half_from_a_cryptographic_source_spec_15_24()
    {
        await using var pair = await BrokerPair.Of();
        var recording = new CallingAdapter(pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        await using var participant = new BrokerParticipant(recording, new BrokerParticipantOptions());
        await using var client = participant.Client();

        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        // * its link started, its inbox subscribed, before its first publication
        Assert.Equal(["start", "subscribe bead/i/ada", "publish bead/s/interop"], recording.Calls.Take(3));

        // its id its adapter's, and none that is no token
        Assert.Equal("ada", participant.Id);
        Assert.Throws<ArgumentException>(() =>
        {
            return new BrokerParticipant(pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "a/b" }));
        });

        // an incarnation and halves of 16 and 8 bytes, never zero, none drawn twice
        var other = new BrokerParticipant(pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" }));

        await other.Start();
        Assert.NotEqual(UInt128.Zero, participant.Incarnation);
        Assert.NotEqual(participant.Incarnation, other.Incarnation);

        var halves = Enumerable.Range(0, 1_000).Select((_) =>
        {
            return participant.DrawHalf();
        }).ToList();

        Assert.DoesNotContain(0UL, halves);
        Assert.Equal(halves.Count, halves.Distinct().Count());
        await other.DisposeAsync();
    }

    [Fact]
    public async Task Closes_each_connection_as_its_link_goes_down_and_connects_anew_as_another_incarnation_resetting_its_peers()
    {
        // ! no will: what closes the server's end is the RESET its participant sends once linked again
        await using var pair = await BrokerPair.Of(new BrokerPairOptions { ClientCapabilities = BrokerCapabilities.Groups | BrokerCapabilities.NoSubscriber });
        await using var first = await pair.Connect();
        await using var second = await pair.Connect();
        var before = pair.ClientParticipant.Incarnation;
        var closes = new ConcurrentQueue<(bool IsClean, bool IsQuick)>();

        first.Close += (isClean, isQuick) =>
        {
            closes.Enqueue((isClean, isQuick));
        };
        second.Close += (isClean, isQuick) =>
        {
            closes.Enqueue((isClean, isQuick));
        };

        // a connect its link goes down under, its OPEN to a name no one answers
        var silent = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "silent" });
        var heard = 0;

        silent.Message += (message) =>
        {
            message.Settle();
            Interlocked.Increment(ref heard);
        };
        await silent.Start();
        await silent.Subscribe(["bead", "s", "quiet"]);

        var pending = pair.ClientParticipant.Client().Connect(new BrokerTransportClientConnectOptions { Server = "quiet", CancellationToken = Cancelled });

        await BrokerPair.Until(
            () =>
            {
                return Volatile.Read(ref heard) == 1;
            },
            "the connect's OPEN reaches the name, unanswered");
        pair.ClientAdapter.Lose();

        var failed = await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return pending.WaitAsync(BrokerPair.Patience, Cancelled);
        });

        Assert.Equal("the link of client went down as it connected", failed.Message);

        // each told dropped, unclean and not quick, as a dropped socket's
        await BrokerPair.Until(
            () =>
            {
                return closes.Count == 2;
            },
            "each connection closes as its link goes down");
        Assert.Equal([(false, false), (false, false)], closes);
        Assert.Equal((ReadyState.Closed, ReadyState.Closed), (first.ReadyState, second.ReadyState));

        // linked again as another incarnation, its peer reset of each connection it held
        await BrokerPair.Until(
            () =>
            {
                return pair.ClientParticipant.IsLinked && pair.Closed.Count == 2;
            },
            "linked again, and the server's ends reset");
        Assert.NotEqual(before, pair.ClientParticipant.Incarnation);
        Assert.Equal([false, false], pair.Closed.Select((close) =>
        {
            return close.IsClean;
        }));
        Assert.Equal(0, pair.Server.Gauges().Counts["connections"]);

        // and it connects through its new incarnation
        await using var third = await pair.Connect();

        Assert.Equal(ReadyState.Open, third.ReadyState);

        // without a reconnection, a link lost stays down, and says so
        var lone = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" });
        await using var alone = new BrokerParticipant(lone, new BrokerParticipantOptions { Reconnects = false });
        var reported = new ConcurrentQueue<string>();

        alone.Error += (reason) =>
        {
            reported.Enqueue(reason.Message);
        };
        await alone.Start();
        lone.Lose();
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty;
            },
            "its link lost, and said so");
        Assert.False(alone.IsLinked);
        Assert.Equal(["the link of bob went down"], reported);
    }

    [Fact]
    public async Task A_parcel_that_would_pass_maximumUnsentBytes_loses_its_connection_with_a_CLOSE_of_4000_whose_sequence_is_the_next_reported_naming_the_bound()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        await using var client = participant.Client(new BrokerTransportClientOptions { MaximumUnsentBytes = 2_048 });
        var reported = new ConcurrentQueue<string>();

        client.Error += (reason) =>
        {
            reported.Enqueue(reason.Message);
        };

        var (_, heard, _) = await AcceptedOf((broker, client), 1_024);

        // * an envelope in three parts of 1,024, 1,024 and 536 bytes, sent at once: each part held
        // to the bound, the third would pass it and goes not, and the CLOSE that loses the
        // connection takes its sequence, the next
        await client.Send(new TransportMessage(new byte[2_500], false));
        await BrokerPair.Until(
            () =>
            {
                return heard.Count == 3 && reported.Count == 1;
            },
            "its two parts and its CLOSE, reported");
        Assert.Equal([(BrokerParcelKinds.Data, 3UL, (int?)null), (BrokerParcelKinds.Data, 4UL, null), (BrokerParcelKinds.Close, 5UL, 4000)], heard.Select((parcel) =>
        {
            return (parcel.Kind, parcel.Sequence, parcel.Code);
        }));
        Assert.Equal(["the connection to acceptor is closed with 4000: what waits for its broker would pass maximumUnsentBytes, 2048 bytes"], reported);
    }

    [Fact]
    public async Task A_parcel_that_does_not_read_closes_its_connection_with_1002_at_once_but_a_kind_to_come_which_is_taken_in_its_order()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        await using var client = participant.Client();
        var reported = new ConcurrentQueue<string>();

        client.Error += (reason) =>
        {
            reported.Enqueue(reason.Message);
        };

        var (acceptor, heard, opener) = await AcceptedOf((broker, client), 65_536);

        // * a kind to come below the next awaited is a copy, dropped in silence
        await acceptor.Publish(new BrokerPublication
        {
            Topic = ["bead", "i", "ada"],
            Payload = BrokerParcels.Encode(new BrokerParcel { Kind = 0x0A, Opener = opener, Acceptor = AcceptorHalf, Sequence = 1 }),
        });

        // any other that does not read closes at once, whatever its sequence, a copy's among them
        var kept = BrokerParcels.Encode(new BrokerParcel { Kind = BrokerParcelKinds.Ping, Opener = opener, Acceptor = AcceptorHalf, Sequence = 1 });

        kept[3] = 1;
        await acceptor.Publish(new BrokerPublication { Topic = ["bead", "i", "ada"], Payload = kept });
        await BrokerPair.Until(
            () =>
            {
                return heard.Count == 1 && reported.Count == 1;
            },
            "its CLOSE, reported");
        Assert.Equal([(BrokerParcelKinds.Close, 3UL, (int?)1002)], heard.Select((parcel) =>
        {
            return (parcel.Kind, parcel.Sequence, parcel.Code);
        }));
        Assert.Equal(["the connection to acceptor is closed with 1002: a parcel that does not read: a kept byte that is not 0"], reported);
    }

    [Fact]
    public async Task Refuses_a_send_whose_room_fits_no_part_and_keeps_the_connection_on_the_client_and_the_server_alike()
    {
        var broker = new MemoryBroker();

        // adapters whose broker publishes 28 bytes at most to a peer's inbox: a prefix, and no more
        await using var serving = new BrokerParticipant(new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" })) { Room = 28 });
        await using var connecting = new BrokerParticipant(new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" })) { Room = 28 });
        await using var server = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        await using var client = connecting.Client();
        var handles = new ConcurrentQueue<string>();
        const string Refusal = "a parcel of 28 bytes leaves no byte of an envelope beside its credential (Parameter 'message')";

        server.Connection += handles.Enqueue;
        await server.Start();
        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await BrokerPair.Until(
            () =>
            {
                return handles.Count == 1;
            },
            "the server tells the connection open");

        Assert.Equal(Refusal, (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return client.Send(new TransportMessage(new byte[1], false));
        })).Message);
        Assert.Equal(Refusal, (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return server.Send(new TransportMessage(new byte[1], false), handles.Single());
        })).Message);
        Assert.Equal((ReadyState.Open, 1L), (client.ReadyState, server.Gauges().Counts["connections"]));
    }

    [Fact]
    public void Is_refused_as_built_over_an_adapter_whose_inbox_takes_a_parcel_under_1_024_bytes()
    {
        var narrow = new MemoryBroker(new MemoryBrokerOptions { MaximumMessageBytes = 1_023 }).Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });

        Assert.Equal("a participant's inbox takes a parcel of 1,024 bytes at least, and the adapter of ada takes 1023 (Parameter 'adapter')", Assert.Throws<ArgumentException>(() =>
        {
            return new BrokerParticipant(narrow);
        }).Message);
        Assert.Equal("ada", new BrokerParticipant(new MemoryBroker(new MemoryBrokerOptions { MaximumMessageBytes = 1_024 }).Adapter(new MemoryBrokerAdapterOptions { Id = "ada" })).Id);
    }

    [Fact]
    public void Is_refused_as_built_with_a_minimumBodyBytesPerSecond_of_0_as_an_HTTP_server_is()
    {
        var adapter = new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });

        Assert.Equal("MinimumBodyBytesPerSecond is a whole number above 0, not 0 (Parameter 'MinimumBodyBytesPerSecond')", Assert.Throws<ArgumentOutOfRangeException>(() =>
        {
            return new BrokerParticipant(adapter, new BrokerParticipantOptions { MinimumBodyBytesPerSecond = 0 });
        }).Message);
        Assert.Equal("ada", new BrokerParticipant(adapter, new BrokerParticipantOptions { MinimumBodyBytesPerSecond = 1 }).Id);
    }

    [Fact]
    public void Refuses_a_server_transport_a_name_another_of_its_server_transports_serves()
    {
        var participant = new BrokerParticipant(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));

        _ = participant.Server(new BrokerTransportServerOptions { Names = ["interop", "echo"] });
        Assert.Equal("the name echo is served already by a server transport of this participant (Parameter 'options')", Assert.Throws<ArgumentException>(() =>
        {
            return participant.Server(new BrokerTransportServerOptions { Names = ["other", "echo"] });
        }).Message);

        // the one refused holds none of its names
        Assert.NotNull(participant.Server(new BrokerTransportServerOptions { Names = ["other"] }));
    }

    [Fact]
    public void Refuses_a_server_transport_whose_names_give_one_name_twice()
    {
        var participant = new BrokerParticipant(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));

        Assert.Equal("the name echo is given twice (Parameter 'options')", Assert.Throws<ArgumentException>(() =>
        {
            return participant.Server(new BrokerTransportServerOptions { Names = ["echo", "other", "echo"] });
        }).Message);

        // * the one refused reserved nothing
        Assert.NotNull(participant.Server(new BrokerTransportServerOptions { Names = ["echo"] }));
    }

    [Fact]
    public async Task Closes_each_connection_bound_to_the_incarnation_a_GONE_names_and_none_bound_to_another()
    {
        await using var pair = await BrokerPair.Of();
        await using var first = await pair.Connect();
        await using var second = await pair.Connect();
        var bob = new BrokerParticipant(pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" }), new BrokerParticipantOptions { Scheduler = pair.Scheduler });
        await using var third = bob.Client();
        var publisher = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "will" });

        await third.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await publisher.Start();
        await BrokerPair.Until(
            () =>
            {
                return pair.Server.Gauges().Counts["departures"] == 2;
            },
            "the server subscribes each peer's departure");

        // a GONE of another incarnation of the client's closes none
        IReadOnlyList<string> departure = ["bead", "d", "client"];
        var other = pair.ClientParticipant.Incarnation + 1;

        await publisher.Publish(new BrokerPublication { Topic = departure, Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Gone, Incarnation = other, Id = "client" }) });
        await pair.Scheduler.WhenIdle();
        Assert.Equal(3, pair.Server.Gauges().Counts["connections"]);

        // * one of its incarnation closes each connection bound to it, unclean, and none of bob's
        await publisher.Publish(new BrokerPublication { Topic = departure, Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Gone, Incarnation = pair.ClientParticipant.Incarnation, Id = "client" }) });
        await BrokerPair.Until(
            () =>
            {
                return pair.Closed.Count == 2;
            },
            "the client's two connections close");
        Assert.Equal([(false, "type=BROKER;participant=client;ordinal=1"), (false, "type=BROKER;participant=client;ordinal=2")], pair.Closed.OrderBy((close) =>
        {
            return close.ConnectionHandle;
        }, StringComparer.Ordinal));
        Assert.Equal((1L, 1L), (pair.Server.Gauges().Counts["connections"], pair.Server.Gauges().Counts["departures"]));
        await bob.DisposeAsync();
    }

    [Fact]
    public async Task Acknowledges_a_message_once_taken_or_dropped_as_a_copy_never_after_its_router_is_done_with_it()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = await pair.Connect();
        var unsettledAsTold = new ConcurrentQueue<int>();
        var routerDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        // a router that takes its time: told, and done much later
        pair.Server.Message += (_, _) =>
        {
            unsettledAsTold.Enqueue(pair.ServerAdapter.Unsettled);
            _ = routerDone.Task;
        };
        await pair.Scheduler.WhenIdle();

        await client.Send(new TransportMessage((byte[])[0xA1, 0x16, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01], false));
        await BrokerPair.Until(
            () =>
            {
                return unsettledAsTold.Count == 1 && pair.ServerAdapter.Unsettled == 0;
            },
            "the envelope told, and its message acknowledged");

        // * taken before it was acknowledged, and acknowledged with the router not done
        Assert.Equal([1], unsettledAsTold);
        Assert.False(routerDone.Task.IsCompleted);

        // a copy, dropped as one, told nothing and acknowledged all the same
        pair.Broker.Fault(MemoryBrokerFault.Copy, new MemoryBrokerFaultOptions { Topic = ["bead", "i", "server"] });
        await client.Send(new TransportMessage((byte[])[0xA1, 0x16, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03], false));
        await BrokerPair.Until(
            () =>
            {
                return unsettledAsTold.Count == 2 && pair.ServerAdapter.Unsettled == 0;
            },
            "the envelope told once, and both its messages acknowledged");
        await pair.Scheduler.WhenIdle();
        Assert.Equal(2, unsettledAsTold.Count);
        Assert.Equal(0, pair.ServerAdapter.Unsettled);
        Assert.False(routerDone.Task.IsCompleted);
        routerDone.SetResult();
    }

    [Fact]
    public void Is_refused_as_built_when_its_application_requires_delivery_at_least_once_of_an_adapter_that_gives_it_at_most_once()
    {
        var broker = new MemoryBroker();
        var atMostOnce = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada", Delivery = BrokerDelivery.AtMostOnce });

        var refused = Assert.Throws<ArgumentException>(() =>
        {
            return new BrokerParticipant(atMostOnce, new BrokerParticipantOptions { RequireDelivery = BrokerDelivery.AtLeastOnce });
        });

        Assert.Equal("its application requires delivery at least once, and the adapter of ada gives it at most once (Parameter 'options')", refused.Message);

        // what it requires, or less where nothing is required, is taken
        _ = new BrokerParticipant(atMostOnce);
        _ = new BrokerParticipant(atMostOnce, new BrokerParticipantOptions { RequireDelivery = BrokerDelivery.AtMostOnce });
        _ = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" }), new BrokerParticipantOptions { RequireDelivery = BrokerDelivery.AtLeastOnce });
    }

    [Fact]
    public async Task Holds_a_connection_secure_only_while_both_its_legs_are()
    {
        foreach (var insecure in new[] { "ada", "server" })
        {
            var broker = new MemoryBroker();

            CallingAdapter AdapterOf(string id)
            {
                return new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = id })) { Secure = id == insecure ? false : null };
            }

            await using var serving = new BrokerParticipant(AdapterOf("server"));
            // its application saying its own leg secure changes nothing of its peer's
            await using var server = serving.Server(new BrokerTransportServerOptions { Names = ["interop"], Secure = insecure == "ada" ? true : null });
            await using var connecting = new BrokerParticipant(AdapterOf("ada"));
            await using var client = connecting.Client();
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

            // * one leg not secure, as its OPEN or its ACCEPT says: neither end holds it secure
            Assert.Equal((ReadyState.Open, false, false), (client.ReadyState, client.IsSecure, server.IsSecure(handles.Single())));
        }
    }

    [Fact]
    public async Task Starts_anew_once_a_start_failed()
    {
        var broker = new MemoryBroker();
        var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        await using var participant = new BrokerParticipant(adapter);

        // its broker holds a link of its id already: its first start is refused
        await adapter.Start();
        Assert.Equal("the link of ada is up already", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return participant.Start();
        })).Message);
        await adapter.Stop();

        // * the next starts another
        await participant.Start();
        Assert.True(participant.IsLinked);
    }

    [Fact]
    public async Task Counts_its_connections_half_open_among_them_what_they_hold_in_parts_and_what_waits_for_its_broker_by_the_same_keys_on_its_own_face_and_its_server_transport_s()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }), new BrokerParticipantOptions
        {
            HeldBytesBudget = 4_096,
            MaximumEnvelopePartsBytes = 2_048,
            Scheduler = scheduler,
        });
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], MaximumConnections = 8, MaximumUnsentBytes = 65_536 });
        var peer = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" });
        var heard = new ConcurrentQueue<BrokerParcel>();
        IReadOnlyList<string> inbox = ["bead", "i", "server"];

        peer.Message += (message) =>
        {
            heard.Enqueue(BrokerParcels.Read(message.Payload).Parcel!);
            message.Settle();
        };
        await peer.Start();
        await peer.Subscribe(["bead", "i", "peer"]);
        await server.Start();
        await peer.Publish(new BrokerPublication
        {
            Topic = ["bead", "s", "interop"],
            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = AcceptorHalf, Sequence = 1, Id = "peer", Incarnation = 0xC0, Bound = 65_536 }),
        });
        await scheduler.WhenIdle();

        var acceptor = heard.Single().Acceptor;
        var none = new Dictionary<string, long>
        {
            ["connections"] = 0,
            ["departures"] = 0,
            ["halfOpen"] = 0,
            ["largestPartsBytes"] = 0,
            ["largestUnsentBytes"] = 0,
            ["partsBytes"] = 0,
            ["unsentBytes"] = 0,
        };

        // half-open, its third leg awaited
        Assert.Equal(new Dictionary<string, long>(none) { ["halfOpen"] = 1 }, participant.Gauges().Counts);

        // * open, and 100 bytes of an envelope held in parts
        await peer.Publish(new BrokerPublication { Topic = inbox, Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Ping, Opener = AcceptorHalf, Acceptor = acceptor, Sequence = 2 }) });
        await peer.Publish(new BrokerPublication
        {
            Topic = inbox,
            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Data, Flags = BrokerParcelFlags.More, Opener = AcceptorHalf, Acceptor = acceptor, Sequence = 3, Carried = new byte[100] }),
        });
        await scheduler.WhenIdle();

        var held = new Dictionary<string, long>(none)
        {
            ["connections"] = 1,
            ["departures"] = 1,
            ["largestPartsBytes"] = 100,
            ["partsBytes"] = 100,
        };

        Assert.Equal(held, participant.Gauges().Counts);
        Assert.Equal(new Dictionary<string, long>(held) { ["names"] = 1 }, server.Gauges().Counts);
        Assert.Equal(new Dictionary<string, long> { ["largestPartsBytes"] = 2_048, ["partsBytes"] = 4_096, ["unsentBytes"] = 65_536, ["largestUnsentBytes"] = 65_536 }, participant.Gauges().Ceilings);
        Assert.Equal(new Dictionary<string, long> { ["connections"] = 8, ["halfOpen"] = 8, ["largestPartsBytes"] = 2_048, ["largestUnsentBytes"] = 65_536, ["partsBytes"] = 4_096 }, server.Gauges().Ceilings);

        // * a tie: the most unsent bytes against the smallest ceiling among the connections tied, the
        // larger held last
        await using var tied = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "tied" }), new BrokerParticipantOptions { Scheduler = scheduler });
        await using var small = tied.Server(new BrokerTransportServerOptions { Names = ["small"], MaximumUnsentBytes = 1_000_000 });
        await using var large = tied.Server(new BrokerTransportServerOptions { Names = ["large"], MaximumUnsentBytes = 2_000_000 });
        var opener = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "opener" });

        // its inbox subscribed, so that an ACCEPT to it is taken, and nothing ends either connection
        opener.Message += (message) =>
        {
            message.Settle();
        };
        await opener.Start();
        await opener.Subscribe(["bead", "i", "opener"]);

        foreach (var (served, name, half) in new[] { (small, "small", 0xA2_00_00_00_00_00_00_01UL), (large, "large", 0xA2_00_00_00_00_00_00_02UL) })
        {
            await served.Start();
            await opener.Publish(new BrokerPublication
            {
                Topic = ["bead", "s", name],
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = half, Sequence = 1, Id = "opener", Incarnation = 0xC0, Bound = 65_536 }),
            });
            await scheduler.WhenIdle();
        }

        Assert.Equal((0L, 2L), (tied.Gauges().Counts["largestUnsentBytes"], tied.Gauges().Counts["halfOpen"]));
        Assert.Equal((1_000_000L, 3_000_000L), (tied.Gauges().Ceilings["largestUnsentBytes"], tied.Gauges().Ceilings["unsentBytes"]));
    }

    [Fact]
    public async Task Is_refused_as_built_with_a_root_that_is_no_token_and_names_each_topic_by_the_root_it_is_given()
    {
        var broker = new MemoryBroker();

        Assert.Equal("a participant's root is a token of base64url's alphabet, 1 to 64 characters, not \"a.b\" (Parameter 'options')", Assert.Throws<ArgumentException>(() =>
        {
            return new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Root = "a.b" });
        }).Message);

        var recording = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" }));
        await using var participant = new BrokerParticipant(recording, new BrokerParticipantOptions { Root = "deploy" });

        await participant.Start();
        Assert.Equal("deploy", participant.Root);
        Assert.Equal(["start", "subscribe deploy/i/bob"], recording.Calls);
    }

    [Fact]
    public async Task Lets_a_listener_go_fails_a_connect_awaiting_its_answer_as_it_stops_and_stops_once()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Scheduler = scheduler });
        var silent = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "silent" });
        var heard = new ConcurrentQueue<byte>();
        var reported = new ConcurrentQueue<string>();
        IReadOnlyList<string> inbox = ["bead", "i", "ada"];

        void Listener(Exception reason)
        {
            reported.Enqueue(reason.Message);
        }

        silent.Message += (message) =>
        {
            heard.Enqueue(BrokerParcels.Read(message.Payload).Parcel!.Kind);
            message.Settle();
        };
        await silent.Start();
        await silent.Subscribe(["bead", "s", "interop"]);
        participant.Error += Listener;

        // a connect whose OPEN reached a name nobody answers
        var pending = participant.Client().Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        await BrokerPair.Until(
            () =>
            {
                return heard.Count == 1;
            },
            "its OPEN reaches the name");

        // a listener let go of hears no more
        await silent.Publish(new BrokerPublication { Topic = inbox, Payload = (byte[])[0xB1] });
        await scheduler.WhenIdle();
        participant.Error -= Listener;
        await silent.Publish(new BrokerPublication { Topic = inbox, Payload = (byte[])[0xB1] });
        await scheduler.WhenIdle();
        Assert.Equal([BrokerParcelKinds.Open], heard);
        Assert.Equal((0L, 0L), (participant.Gauges().Counts["connections"], participant.Gauges().Counts["departures"]));

        await participant.Stop();

        // * the connect fails as its participant stops, and a second stop does nothing
        Assert.Equal("the participant ada stopped as it connected", (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return pending.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        await participant.Stop();
        Assert.False(participant.IsLinked);
        Assert.Equal(["a message to the inbox of ada is no parcel: 1 byte, under a parcel's 28"], reported);
        await participant.DisposeAsync();

        // * taken over, then stopped: a stop leaves the fence, so a connect reads the takeover's words
        var cat = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "cat" });
        var fenced = new BrokerParticipant(cat, new BrokerParticipantOptions { Scheduler = scheduler, Reconnects = false });
        var fencing = Hearing(fenced);

        await fenced.Start();
        cat.TakeOver();
        await BrokerPair.Until(
            () =>
            {
                return !fencing.IsEmpty;
            },
            "its takeover reported");
        await fenced.Stop();
        Assert.Equal("the link of cat was taken over by another link of its id, and connects no more until it is started again", (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return fenced.Client().Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        })).Message);
        await fenced.DisposeAsync();
    }

    // spec 15.21
    [Fact]
    public async Task Fails_a_start_its_stop_overtakes_what_its_adapter_s_start_failed_with_as_its_cause()
    {
        var broker = new MemoryBroker();
        var giving = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" })) { GivesUp = true };
        var participant = new BrokerParticipant(giving);
        var starting = participant.Start();

        await BrokerPair.Until(
            () =>
            {
                return giving.Calls.SequenceEqual(["start"]);
            },
            "its start asked");
        await participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);

        // * its start fails as a link fails, its adapter's failure its cause, by its words
        var failed = await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting.WaitAsync(BrokerPair.Patience, Cancelled);
        });

        Assert.Equal("the participant ada stopped as it started", failed.Message);
        Assert.Equal("the adapter gave up its start", failed.InnerException?.Message);
        Assert.Equal(["start", "stop"], giving.Calls);
    }

    [Fact]
    public async Task Closes_a_connection_with_1002_for_a_parcel_of_a_layout_to_come_an_ACCEPT_on_it_open_or_another_kind_between_an_envelope_s_parts_and_with_4000_at_a_gap_a_kind_to_come_leaves()
    {
        var part = new BrokerParcel { Kind = BrokerParcelKinds.Data, Flags = BrokerParcelFlags.More, Acceptor = AcceptorHalf, Sequence = 2, Carried = (byte[])[0xA1] };
        var cases = new (int Code, Func<ulong, byte[][]> Parcels, string Why)[]
        {
            (1002, (opener) =>
            {
                return [BrokerParcels.Encode(new BrokerParcel { Layout = 0xB2, Kind = BrokerParcelKinds.Ping, Opener = opener, Acceptor = AcceptorHalf, Sequence = 2 })];
            }, "a parcel of a layout to come, 0xB2"),
            (1002, (opener) =>
            {
                return [BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Accept, Opener = opener, Acceptor = AcceptorHalf, Sequence = 2, Id = "acceptor", Incarnation = 0xC0, Bound = 65_536 })];
            }, "an ACCEPT on a connection open"),
            (1002, (opener) =>
            {
                return [BrokerParcels.Write(part with { Opener = opener }), BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Pong, Opener = opener, Acceptor = AcceptorHalf, Sequence = 3, Answers = 2 })];
            }, "a PONG between an envelope's parts"),
            (1002, (opener) =>
            {
                return [BrokerParcels.Write(part with { Opener = opener }), BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Close, Opener = opener, Acceptor = AcceptorHalf, Sequence = 3, Code = 1000 })];
            }, "a CLOSE between an envelope's parts"),
            (4000, (opener) =>
            {
                return [BrokerParcels.Encode(new BrokerParcel { Kind = 0x0A, Opener = opener, Acceptor = AcceptorHalf, Sequence = 5 })];
            }, "a parcel lost: 2 was awaited, and 5 came"),
        };

        foreach (var (code, parcels, why) in cases)
        {
            var broker = new MemoryBroker();
            await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
            await using var client = participant.Client();
            var reported = new ConcurrentQueue<string>();
            var closes = new ConcurrentQueue<bool>();

            client.Error += (reason) =>
            {
                reported.Enqueue(reason.Message);
            };
            client.Close += (isClean, _) =>
            {
                closes.Enqueue(isClean);
            };

            var (acceptor, heard, opener) = await AcceptedOf((broker, client), 65_536);

            foreach (var payload in parcels(opener))
            {
                await acceptor.Publish(new BrokerPublication { Topic = ["bead", "i", "ada"], Payload = payload });
            }

            // * its CLOSE the next of its sequence, after its OPEN and its third leg; reported, unclean
            await BrokerPair.Until(
                () =>
                {
                    return heard.Count == 1 && reported.Count == 1 && closes.Count == 1;
                },
                $"its CLOSE, reported: {why}");
            Assert.Equal([(BrokerParcelKinds.Close, 3UL, (int?)code)], heard.Select((parcel) =>
            {
                return (parcel.Kind, parcel.Sequence, parcel.Code);
            }));
            Assert.Equal([string.Create(CultureInfo.InvariantCulture, $"the connection to acceptor is closed with {code}: {why}")], reported);
            Assert.Equal([false], closes);
        }
    }

    [Fact]
    public async Task Ends_a_connection_unclean_once_its_broker_refuses_a_parcel_to_its_peer_s_inbox_reporting_the_refusal_or_says_no_subscriber_takes_it_reporting_nothing()
    {
        foreach (var isRefused in new[] { false, true })
        {
            var broker = new MemoryBroker();
            var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
            await using var participant = new BrokerParticipant(adapter);
            await using var client = participant.Client();
            var reported = new ConcurrentQueue<string>();
            var closes = new ConcurrentQueue<bool>();

            client.Error += (reason) =>
            {
                reported.Enqueue(reason.Message);
            };
            client.Close += (isClean, _) =>
            {
                closes.Enqueue(isClean);
            };

            var (acceptor, _, _) = await AcceptedOf((broker, client), 65_536);

            // * its own link refused by its broker under it, or its peer's inbox gone, as a dropped
            // socket's peer: the refusal alone reported, naming it (spec 15.1, 15.21)
            await (isRefused ? adapter.Stop() : acceptor.Stop());
            await client.Send(new TransportMessage((byte[])[0xA1, 0x16, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01], false));
            // ! its close is told once its state is Closed: awaited by the close, never the state
            await BrokerPair.Until(
                () =>
                {
                    return !closes.IsEmpty;
                },
                $"its connection ends: {isRefused}");
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.Equal([false], closes);
            Assert.Equal(isRefused ? ["its broker refused a DATA: the link of ada is not up"] : (string[])[], reported);
        }
    }

    [Fact]
    public async Task Reports_a_parcel_its_broker_refuses_naming_the_refusal_and_reports_nothing_of_one_no_subscriber_takes()
    {
        var broker = new MemoryBroker();

        // * the ACCEPT to ada refused, the one to bob taken by no subscriber
        var refusing = new RefusingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var participant = new BrokerParticipant(refusing);
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var peer = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" });
        var reported = new ConcurrentQueue<(string Message, string? ConnectionHandle)>();

        server.Error += (reason, connectionHandle) =>
        {
            reported.Enqueue((reason.Message, connectionHandle));
        };
        await peer.Start();
        await server.Start();

        string[] ids = ["ada", "bob"];

        foreach (var (index, id) in ids.Index())
        {
            await peer.Publish(new BrokerPublication
            {
                Topic = ["bead", "s", "interop"],
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = 0xB0_00_00_00_00_00_00_01UL + (uint)index, Sequence = 1, Id = id, Incarnation = 0, Bound = 65_536 }),
            });
        }

        // * both ACCEPTs' outcomes taken once each half-open connection ended, unclean, its handle none
        await BrokerPair.Until(
            () =>
            {
                return refusing.Inboxes.Count == 2;
            },
            "both ACCEPTs published");
        await BrokerPair.Until(
            () =>
            {
                return server.Gauges().Counts["connections"] == 0 && server.Gauges().Counts["halfOpen"] == 0;
            },
            "both half-open connections ended");

        Assert.Equal(["ada", "bob"], refusing.Inboxes);
        Assert.Equal([("its broker refused an ACCEPT: a PUBACK of 0x87, Not authorized", null)], reported);
        await peer.Stop();
    }

    [Fact]
    public async Task Reports_a_CLOSE_its_broker_refuses_once_its_client_let_its_connection_go_and_nothing_where_no_subscriber_takes_it_its_stop_or_its_link_s_loss_fails_it_or_another_connection_took_its_place()
    {
        foreach (var outcome in new[] { "refused", "no subscriber", "stopped", "link lost", "connected again", "connected again, let go too", "a later connect failed", "a later connect under way behind its ACCEPT" })
        {
            var scheduler = new SerialScheduler();
            var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
            var acceptor = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "acceptor" });
            var heard = new ConcurrentQueue<BrokerParcel>();

            acceptor.Message += (message) =>
            {
                heard.Enqueue(BrokerParcels.Read(message.Payload).Parcel!);
                message.Settle();
            };
            await acceptor.Start();
            await acceptor.Subscribe(["bead", "i", "acceptor"]);
            await acceptor.Subscribe(["bead", "s", "interop"]);

            var memory = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });

            // * an OPEN refused once the test asks it, and a PING that settles the held CLOSE once armed
            var refuses = new HashSet<byte>();
            Action? armed = null;
            var holding = new CallingAdapter(memory)
            {
                RefusesKinds = refuses,
                AtPing = () =>
                {
                    armed?.Invoke();
                },
            };
            await using var participant = new BrokerParticipant(holding, new BrokerParticipantOptions { Reconnects = false, Scheduler = scheduler });
            await using var client = participant.Client();
            var reported = new ConcurrentQueue<string>();
            var isOpenAsReported = new ConcurrentQueue<bool>();
            var lost = new ConcurrentQueue<string>();
            var traced = new ConcurrentQueue<(string? Report, long? Connection)>();

            participant.Error += (reason) =>
            {
                lost.Enqueue(reason.Message);
            };
            participant.Debug += (traceEvent) =>
            {
                if (traceEvent.Event == "report")
                {
                    traced.Enqueue((traceEvent.Report, traceEvent.Connection));
                }
            };
            client.Error += (reason) =>
            {
                reported.Enqueue(reason.Message);
                isOpenAsReported.Enqueue(client.ReadyState == ReadyState.Open);
            };

            // its connect answered by the peer's ACCEPT, its third leg heard: the opener's half
            async Task<ulong> Accepted()
            {
                var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

                await BrokerPair.Until(
                    () =>
                    {
                        return heard.Count == 1;
                    },
                    $"its OPEN: {outcome}");

                var opener = heard.Single().Opener;

                await acceptor.Publish(new BrokerPublication
                {
                    Topic = ["bead", "i", "ada"],
                    Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Accept, Opener = opener, Acceptor = AcceptorHalf, Sequence = 1, Id = "acceptor", Incarnation = 0xC0, Bound = 65_536 }),
                });
                await connecting.WaitAsync(BrokerPair.Patience, Cancelled);
                await BrokerPair.Until(
                    () =>
                    {
                        return heard.Count == 2;
                    },
                    $"its third leg: {outcome}");
                heard.Clear();

                return opener;
            }

            // * its CLOSE held as its client lets its connection go, or as its participant stops
            holding.HoldsClose = await Accepted();

            var closing = outcome == "stopped" ? participant.Stop() : client.CloseConnection();

            await BrokerPair.Until(
                () =>
                {
                    return holding.Closing == 1;
                },
                $"its CLOSE held: {outcome}");

            if (outcome == "link lost")
            {
                memory.Lose();
                await BrokerPair.Until(
                    () =>
                    {
                        return !lost.IsEmpty;
                    },
                    "its link lost");
            }
            else if (outcome == "connected again")
            {
                // * its client connected anew, another connection in the place of the one let go
                await Accepted();
            }
            else if (outcome == "connected again, let go too")
            {
                // * the connection in its place let go in turn: the last its connect returned open
                await Accepted();
                await client.CloseConnection();
            }
            else if (outcome == "a later connect failed")
            {
                // * a later connect that never opened: the one let go is still the last returned open
                refuses.Add(BrokerParcelKinds.Open);

                Assert.Equal(
                    "its broker refused an OPEN: a PUBACK of 0x87, Not authorized",
                    (await Assert.ThrowsAsync<ConnectException>(() =>
                    {
                        return client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled }).WaitAsync(BrokerPair.Patience, Cancelled);
                    })).Message);
            }
            else if (outcome == "a later connect under way behind its ACCEPT")
            {
                // * its CLOSE refused as a later connect's third leg goes, before that connect returns:
                // its turn posted ahead of the one that opens that connect
                armed = () =>
                {
                    armed = null;
                    _ = holding.SettleClose(new IOException("a PUBACK of 0x87, Not authorized"));
                };
                await Accepted();
            }

            if (outcome != "a later connect under way behind its ACCEPT")
            {
                // ! its broker's own refusal as its stop is under way, which that stop silences too
                Assert.True(holding.SettleClose(outcome switch
                {
                    "no subscriber" => null,
                    "stopped" => new BrokerDeniedException("a PUBACK of 0x87, Not authorized"),
                    _ => new IOException("a PUBACK of 0x87, Not authorized"),
                }));
            }

            await closing.WaitAsync(BrokerPair.Patience, Cancelled);

            var isReported = outcome is "refused" or "a later connect failed" or "a later connect under way behind its ACCEPT";

            // * its broker's refusal reported, naming it, of the connection its connect returned open
            // last; nothing where none came, or where its stop, its link's loss or a connection in its
            // place failed it (spec 15.1, 15.21)
            if (isReported)
            {
                await BrokerPair.Until(
                    () =>
                    {
                        return !reported.IsEmpty;
                    },
                    "its refusal reported");
            }

            await scheduler.WhenIdle();

            Assert.Equal(isReported ? ["its broker refused a CLOSE: a PUBACK of 0x87, Not authorized"] : (string[])[], reported);

            // and its trace tells a connection's report where it told one alone (debugging 13.6)
            Assert.Equal(
                reported,
                traced.Where((trace) =>
                {
                    return trace.Connection is not null;
                }).Select((trace) =>
                {
                    return trace.Report;
                }));

            // * reported while the later connect was under way, which opens after
            if (outcome == "a later connect under way behind its ACCEPT")
            {
                Assert.Equal([false], isOpenAsReported);
                Assert.Equal(ReadyState.Open, client.ReadyState);
            }

            await acceptor.Stop();
        }
    }

    [Fact]
    public async Task Reports_a_CLOSE_its_broker_refuses_once_its_server_let_its_connection_go_with_its_handle()
    {
        const ulong Opener = 0xB0_00_00_00_00_00_00_01UL;
        var broker = new MemoryBroker();
        var holding = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var participant = new BrokerParticipant(holding);
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var peer = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" });
        var heard = new ConcurrentQueue<BrokerParcel>();
        var opened = new ConcurrentQueue<string>();
        var reported = new ConcurrentQueue<(string Message, string? ConnectionHandle)>();
        var traced = new ConcurrentQueue<(string? Report, string? ConnectionHandle)>();

        participant.Debug += (traceEvent) =>
        {
            if (traceEvent.Event == "report")
            {
                traced.Enqueue((traceEvent.Report, traceEvent.ConnectionHandle));
            }
        };
        peer.Message += (message) =>
        {
            heard.Enqueue(BrokerParcels.Read(message.Payload).Parcel!);
            message.Settle();
        };
        server.Connection += (connectionHandle) =>
        {
            opened.Enqueue(connectionHandle);
        };
        server.Error += (reason, connectionHandle) =>
        {
            reported.Enqueue((reason.Message, connectionHandle));
        };
        await peer.Start();
        await peer.Subscribe(["bead", "i", "peer"]);
        await server.Start();
        await peer.Publish(new BrokerPublication
        {
            Topic = ["bead", "s", "interop"],
            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = Opener, Sequence = 1, Id = "peer", Incarnation = 0xC0, Bound = 65_536 }),
        });
        await BrokerPair.Until(
            () =>
            {
                return heard.Count == 1;
            },
            "its ACCEPT");
        await peer.Publish(new BrokerPublication
        {
            Topic = ["bead", "i", "server"],
            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Ping, Opener = Opener, Acceptor = heard.Single().Acceptor, Sequence = 2 }),
        });
        await BrokerPair.Until(
            () =>
            {
                return opened.Count == 1;
            },
            "its connection open");

        // * its CLOSE held as its server lets the connection go, then refused: reported with its handle
        holding.HoldsClose = Opener;
        Assert.True(await server.CloseConnection(opened.Single()));
        await BrokerPair.Until(
            () =>
            {
                return holding.Closing == 1;
            },
            "its CLOSE held");
        Assert.True(holding.SettleClose(new IOException("a PUBACK of 0x87, Not authorized")));

        // ! its trace follows its server's report in the same turn: both awaited, or the trace is
        // read before that turn ends
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty && !traced.IsEmpty;
            },
            "its refusal reported and traced");
        Assert.Equal([("its broker refused a CLOSE: a PUBACK of 0x87, Not authorized", "type=BROKER;participant=peer;ordinal=1")], reported);

        // and its trace tells the same report, of the same connection (debugging 13.6)
        Assert.Equal([((string?)"its broker refused a CLOSE: a PUBACK of 0x87, Not authorized", (string?)"type=BROKER;participant=peer;ordinal=1")], traced);
        await peer.Stop();
    }

    [Fact]
    public async Task Reports_a_RESET_of_no_connection_its_broker_refuses_on_its_participant_and_on_its_server_with_no_handle_and_nothing_of_one_no_subscriber_takes()
    {
        var broker = new MemoryBroker();

        // * the RESET to ada refused, the one to bob taken by no subscriber
        var refusing = new RefusingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var participant = new BrokerParticipant(refusing);
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var peer = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" });
        var told = new ConcurrentQueue<string>();
        var reported = new ConcurrentQueue<(string Message, string? ConnectionHandle)>();

        participant.Error += (reason) =>
        {
            told.Enqueue(reason.Message);
        };
        server.Error += (reason, connectionHandle) =>
        {
            reported.Enqueue((reason.Message, connectionHandle));
        };
        await peer.Start();
        await server.Start();

        string[] ids = ["ada", "bob"];

        // * an ACCEPT of a connect it never made, answered by a RESET to the inbox it names (spec 15.18)
        foreach (var (index, id) in ids.Index())
        {
            await peer.Publish(new BrokerPublication
            {
                Topic = ["bead", "i", "server"],
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Accept, Opener = 0xB0_00_00_00_00_00_00_01UL + (uint)index, Acceptor = AcceptorHalf, Sequence = 1, Id = id, Incarnation = 0xC0, Bound = 65_536 }),
            });
        }

        await BrokerPair.Until(
            () =>
            {
                return refusing.Inboxes.Count == 2 && !told.IsEmpty && !reported.IsEmpty;
            },
            "both RESETs published, the refused one reported");
        await Task.Delay(50, Cancelled);

        Assert.Equal(["ada", "bob"], refusing.Inboxes);
        Assert.Equal(["its broker refused a RESET: a PUBACK of 0x87, Not authorized"], told);
        Assert.Equal([("its broker refused a RESET: a PUBACK of 0x87, Not authorized", null)], reported);
        await peer.Stop();
    }

    [Fact]
    public async Task Lets_go_of_the_connection_its_connect_drew_once_that_connect_failed_and_reports_nothing_its_broker_refuses_of_that_connection_or_of_its_OPEN_telling_no_close()
    {
        foreach (var path in new[] { "timed out", "closed as it opened", "cancelled as it opened", "disposed as it opened" })
        {
            // ! the time out's clock stepped once its OPEN is held: on the real clock, a timeout
            // that lapses before its participant's turn sends no OPEN to hold
            var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
            var scheduler = new SerialScheduler();
            var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
            var acceptor = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "acceptor" });
            var heard = new ConcurrentQueue<BrokerParcel>();
            using var cancelling = new CancellationTokenSource();
            BrokerTransportClient? disposing = null;

            acceptor.Message += (message) =>
            {
                heard.Enqueue(BrokerParcels.Read(message.Payload).Parcel!);
                message.Settle();
            };
            await acceptor.Start();
            await acceptor.Subscribe(["bead", "i", "acceptor"]);
            await acceptor.Subscribe(["bead", "s", "interop"]);

            // * its OPEN held past its connect's time; or the PING of the connection an ACCEPT drew,
            // with the RESET that lets that connection go once its connect is cancelled or disposed
            byte[] held = path switch
            {
                "timed out" => [BrokerParcelKinds.Open],
                "closed as it opened" => [BrokerParcelKinds.Ping],
                _ => [BrokerParcelKinds.Ping, BrokerParcelKinds.Reset],
            };
            var holding = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }))
            {
                HoldsKinds = held.ToHashSet(),
                AtPing = () =>
                {
                    if (path == "cancelled as it opened")
                    {
                        cancelling.Cancel();
                    }
                    else if (path == "disposed as it opened")
                    {
                        _ = disposing!.DisposeAsync().AsTask();
                    }
                },
            };
            await using var participant = new BrokerParticipant(holding, new BrokerParticipantOptions { Clock = path == "timed out" ? clock : null, Scheduler = scheduler });
            await using var client = participant.Client();
            var reported = new ConcurrentQueue<string>();
            var told = new ConcurrentQueue<string>();
            var closes = new ConcurrentQueue<bool>();
            var traced = new ConcurrentQueue<string?>();

            disposing = client;
            participant.Error += (reason) =>
            {
                told.Enqueue(reason.Message);
            };
            participant.Debug += (traceEvent) =>
            {
                if (traceEvent.Event == "report")
                {
                    traced.Enqueue(traceEvent.Report);
                }
            };
            client.Error += (reason) =>
            {
                reported.Enqueue(reason.Message);
            };
            client.Close += (isClean, _) =>
            {
                closes.Enqueue(isClean);
            };

            var connecting = client.Connect(new BrokerTransportClientConnectOptions
            {
                Server = "interop",
                Timeout = path == "timed out" ? TimeSpan.FromSeconds(1) : System.Threading.Timeout.InfiniteTimeSpan,
                CancellationToken = cancelling.Token,
            });

            if (path != "timed out")
            {
                await BrokerPair.Until(
                    () =>
                    {
                        return heard.Count == 1;
                    },
                    $"its OPEN: {path}");

                var opener = heard.Single().Opener;

                // * its ACCEPT, and, closing it as it opens, a RESET behind it, in one turn of its broker
                await broker.Turn(() =>
                {
                    _ = acceptor.Publish(new BrokerPublication
                    {
                        Topic = ["bead", "i", "ada"],
                        Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Accept, Opener = opener, Acceptor = AcceptorHalf, Sequence = 1, Id = "acceptor", Incarnation = 0xC0, Bound = 65_536 }),
                    });

                    if (path == "closed as it opened")
                    {
                        _ = acceptor.Publish(new BrokerPublication
                        {
                            Topic = ["bead", "i", "ada"],
                            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Reset, Opener = opener, Acceptor = AcceptorHalf }),
                        });
                    }
                });
            }

            // * its connect fails as 15.15 tells it apart: timed out, cancelled, disposed, or its
            // connection closed as it opened
            switch (path)
            {
                case "timed out":
                    await BrokerPair.Until(
                        () =>
                        {
                            return holding.HeldKinds.Count == 1;
                        },
                        "its OPEN held: timed out");
                    await clock.UntilArmed(TimeSpan.FromSeconds(1), BrokerPair.Patience);
                    await clock.Advance(TimeSpan.FromSeconds(1));
                    await Assert.ThrowsAsync<TimeoutException>(() =>
                    {
                        return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
                    });

                    break;

                case "cancelled as it opened":
                    await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                    {
                        return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
                    });

                    break;

                default:
                    Assert.Equal(
                        path == "disposed as it opened" ? "the transport client was disposed as it connected" : "the server closed the connection as it opened",
                        (await Assert.ThrowsAsync<ConnectException>(() =>
                        {
                            return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
                        })).Message);

                    break;
            }

            await BrokerPair.Until(
                () =>
                {
                    return holding.HeldKinds.Count == held.Length;
                },
                $"what it holds: {path}");
            Assert.Equal(held, holding.HeldKinds);

            // * each refused once its connect failed: its OPEN's refusal a late failure of what its
            // connect awaited, and its connection's, one whose connect never opened, each reported
            // nowhere (spec 15.15, 15.21)
            foreach (var _ in held)
            {
                Assert.True(holding.SettleParcel(new IOException("a PUBACK of 0x87, Not authorized")));
            }

            await scheduler.WhenIdle();
            Assert.Empty(reported);
            Assert.Empty(told);

            // and a connection its connect never returned tells no close, and its trace no report
            Assert.Empty(closes);
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.Empty(traced);
            await acceptor.Stop();
        }
    }

    [Fact]
    public async Task Reports_nothing_its_broker_refuses_of_a_connection_whose_connect_never_opened_whether_the_refusal_comes_before_that_connect_failed_or_as_a_dispose_gives_it_up()
    {
        foreach (var path in new[] { "refused once it closed as it opened", "refused as a dispose gives it up" })
        {
            var scheduler = new SerialScheduler();
            var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
            var acceptor = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "acceptor" });
            var heard = new ConcurrentQueue<BrokerParcel>();
            BrokerTransportClient? disposing = null;

            acceptor.Message += (message) =>
            {
                heard.Enqueue(BrokerParcels.Read(message.Payload).Parcel!);
                message.Settle();
            };
            await acceptor.Start();
            await acceptor.Subscribe(["bead", "i", "acceptor"]);
            await acceptor.Subscribe(["bead", "s", "interop"]);

            // * its PING refused at once, behind its server's RESET that closes its connection as it opens
            // and before its connect returns; or a dispose gives its connect up as its PING goes, refused
            // at once
            var isClosed = path == "refused once it closed as it opened";
            var holding = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }))
            {
                RefusesKinds = new HashSet<byte> { BrokerParcelKinds.Ping },
                AtPing = () =>
                {
                    if (!isClosed)
                    {
                        _ = disposing!.DisposeAsync().AsTask();
                    }
                },
            };
            await using var participant = new BrokerParticipant(holding, new BrokerParticipantOptions { Scheduler = scheduler });
            await using var client = participant.Client();
            var reported = new ConcurrentQueue<string>();
            var told = new ConcurrentQueue<string>();
            var closes = new ConcurrentQueue<bool>();
            var traced = new ConcurrentQueue<string?>();

            disposing = client;
            participant.Error += (reason) =>
            {
                told.Enqueue(reason.Message);
            };
            participant.Debug += (traceEvent) =>
            {
                if (traceEvent.Event == "report")
                {
                    traced.Enqueue(traceEvent.Report);
                }
            };
            client.Error += (reason) =>
            {
                reported.Enqueue(reason.Message);
            };
            client.Close += (isClean, _) =>
            {
                closes.Enqueue(isClean);
            };

            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

            await BrokerPair.Until(
                () =>
                {
                    return heard.Count == 1;
                },
                $"its OPEN: {path}");

            var opener = heard.Single().Opener;

            // * its ACCEPT, and, closing it as it opens, a RESET behind it, in one turn of its broker
            await broker.Turn(() =>
            {
                _ = acceptor.Publish(new BrokerPublication
                {
                    Topic = ["bead", "i", "ada"],
                    Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Accept, Opener = opener, Acceptor = AcceptorHalf, Sequence = 1, Id = "acceptor", Incarnation = 0xC0, Bound = 65_536 }),
                });

                if (isClosed)
                {
                    _ = acceptor.Publish(new BrokerPublication
                    {
                        Topic = ["bead", "i", "ada"],
                        Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Reset, Opener = opener, Acceptor = AcceptorHalf }),
                    });
                }
            });

            Assert.Equal(
                isClosed ? "the server closed the connection as it opened" : "the transport client was disposed as it connected",
                (await Assert.ThrowsAsync<ConnectException>(() =>
                {
                    return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
                })).Message);
            await scheduler.WhenIdle();
            Assert.Empty(reported);
            Assert.Empty(told);
            Assert.Empty(closes);
            Assert.Equal(ReadyState.Closed, client.ReadyState);

            // and its trace tells no report (debugging 13.6)
            Assert.Empty(traced);
            await acceptor.Stop();
        }
    }

    [Fact]
    public async Task Fails_a_connect_naming_what_ended_it_its_cause_where_its_broker_refuses_its_OPEN_or_its_connection_ends_as_it_opens_and_reports_nothing()
    {
        foreach (var path in new[] { "OPEN refused", "OPEN failed by its link loss", "PING refused", "PING taken by no subscriber", "lost to a gap", "closed with 1002", "lost its link as it opened", "stopped", "stopped as its opening waits", "closed by its server" })
        {
            var scheduler = new SerialScheduler();
            var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
            var acceptor = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "acceptor" });
            var memory = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
            var heard = new ConcurrentQueue<BrokerParcel>();
            BrokerParticipant? stopping = null;
            var isAsked = false;

            acceptor.Message += (message) =>
            {
                heard.Enqueue(BrokerParcels.Read(message.Payload).Parcel!);
                message.Settle();
            };
            await acceptor.Start();
            await acceptor.Subscribe(["bead", "i", "acceptor"]);
            await acceptor.Subscribe(["bead", "s", "interop"]);

            // * its OPEN or its PING refused at once, its OPEN held, its PING taken by no subscriber,
            // or, as its PING goes, its link lost or its participant stopped, at once or once its
            // connect's answer returned and before its opening turn
            var holding = new CallingAdapter(memory)
            {
                HoldsKinds = path switch
                {
                    "OPEN failed by its link loss" => new HashSet<byte> { BrokerParcelKinds.Open },
                    "stopped as its opening waits" => new HashSet<byte> { BrokerParcelKinds.Ping },
                    _ => new HashSet<byte>(),
                },
                RefusesKinds = path switch
                {
                    "OPEN refused" => new HashSet<byte> { BrokerParcelKinds.Open },
                    "PING refused" => new HashSet<byte> { BrokerParcelKinds.Ping },
                    _ => new HashSet<byte>(),
                },
                UnheardKinds = path == "PING taken by no subscriber" ? new HashSet<byte> { BrokerParcelKinds.Ping } : new HashSet<byte>(),
                AtPing = () =>
                {
                    if (path == "stopped")
                    {
                        _ = stopping!.Stop();
                    }
                    else if (path == "lost its link as it opened")
                    {
                        // ! in this turn of its broker's, ahead of the turn that opens the connection
                        memory.Lost(new BrokerDown());
                    }
                    else if (path == "stopped as its opening waits")
                    {
                        // ! its scheduler held, behind the turn that takes its ACCEPT, until its connect
                        // asks its opening turn, then its participant stopped: what was queued before
                        // the hold, the subscription to its peer's departure its connection's open
                        // asks, has run by then and posts nothing, and its PING, held, asks no turn,
                        // so the one turn asked meanwhile is the opening turn
                        scheduler.Post(() =>
                        {
                            isAsked = SpinWait.SpinUntil(
                                () =>
                                {
                                    return scheduler.Queued >= 1;
                                },
                                BrokerPair.Patience);
                            _ = stopping!.Stop();
                        });
                    }
                },
            };
            await using var participant = new BrokerParticipant(holding, new BrokerParticipantOptions { Scheduler = scheduler });
            await using var client = participant.Client();
            var reported = new ConcurrentQueue<string>();
            var told = new ConcurrentQueue<string>();
            var closes = new ConcurrentQueue<bool>();
            var traced = new ConcurrentQueue<string?>();
            var downs = new ConcurrentQueue<string?>();

            stopping = participant;
            participant.Error += (reason) =>
            {
                told.Enqueue(reason.Message);
            };
            participant.Debug += (traceEvent) =>
            {
                if (traceEvent.Event == "report")
                {
                    traced.Enqueue(traceEvent.Report);
                }
                else if (traceEvent is { Event: "link", State: "down" })
                {
                    downs.Enqueue(traceEvent.State);
                }
            };
            client.Error += (reason) =>
            {
                reported.Enqueue(reason.Message);
            };
            client.Close += (isClean, _) =>
            {
                closes.Enqueue(isClean);
            };

            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

            if (path == "OPEN failed by its link loss")
            {
                // * its link lost as its OPEN's word is held, then that word failed by that loss
                await BrokerPair.Until(
                    () =>
                    {
                        return holding.HeldKinds.Count == 1;
                    },
                    $"its OPEN held: {path}");
                memory.Lose();
                await BrokerPair.Until(
                    () =>
                    {
                        return !downs.IsEmpty;
                    },
                    $"its link lost: {path}");
                Assert.True(holding.SettleParcel(new IOException("its link was lost")));
            }
            else if (path != "OPEN refused")
            {
                await BrokerPair.Until(
                    () =>
                    {
                        return heard.Count == 1;
                    },
                    $"its OPEN: {path}");

                var opener = heard.Single().Opener;

                // * its ACCEPT, and behind it a parcel past the next awaited, a DATA carrying a
                // credential, or its server's RESET, in one turn of its broker
                await broker.Turn(() =>
                {
                    _ = acceptor.Publish(new BrokerPublication
                    {
                        Topic = ["bead", "i", "ada"],
                        Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Accept, Opener = opener, Acceptor = AcceptorHalf, Sequence = 1, Id = "acceptor", Incarnation = 0xC0, Bound = 65_536 }),
                    });

                    if (path == "lost to a gap")
                    {
                        _ = acceptor.Publish(new BrokerPublication
                        {
                            Topic = ["bead", "i", "ada"],
                            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Ping, Opener = opener, Acceptor = AcceptorHalf, Sequence = 3 }),
                        });
                    }
                    else if (path == "closed with 1002")
                    {
                        _ = acceptor.Publish(new BrokerPublication
                        {
                            Topic = ["bead", "i", "ada"],
                            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Data, Flags = BrokerParcelFlags.Credential, Opener = opener, Acceptor = AcceptorHalf, Sequence = 2, Carried = new byte[] { 1 }, Credential = "Bearer token" }),
                        });
                    }
                    else if (path == "closed by its server")
                    {
                        _ = acceptor.Publish(new BrokerPublication
                        {
                            Topic = ["bead", "i", "ada"],
                            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Reset, Opener = opener, Acceptor = AcceptorHalf }),
                        });
                    }
                });
            }

            var failed = await Assert.ThrowsAsync<ConnectException>(() =>
            {
                return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
            });

            // * what ended it, named, its cause where it is a refusal or a loss of its own; its link's
            // loss as a connect awaiting its answer fails; its server's close or its participant's stop
            // in their own words, with no cause (spec 15.21)
            var cause = path switch
            {
                "OPEN refused" => "a PUBACK of 0x87, Not authorized",
                "PING refused" => "its broker refused a PING: a PUBACK of 0x87, Not authorized",
                "lost to a gap" => "the connection to acceptor is closed with 4000: a parcel lost: 2 was awaited, and 3 came",
                "closed with 1002" => "the connection to acceptor is closed with 1002: a DATA toward its client carries a credential, which no server's does",
                _ => null,
            };
            var words = path switch
            {
                "OPEN refused" => "its broker refused an OPEN: a PUBACK of 0x87, Not authorized",
                "OPEN failed by its link loss" or "lost its link as it opened" => "the link of ada went down as it connected",
                "stopped" or "stopped as its opening waits" => "the participant ada stopped as it connected",
                "PING taken by no subscriber" or "closed by its server" => "the server closed the connection as it opened",
                _ => cause,
            };

            Assert.Equal((words, cause), (failed.Message, failed.InnerException?.Message));

            // * its PING's refusal carries its broker's word beneath it
            if (path == "PING refused")
            {
                Assert.Equal("a PUBACK of 0x87, Not authorized", failed.InnerException?.InnerException?.Message);
            }

            // its stop met once its connect's answer returned, before its opening turn
            if (path == "stopped as its opening waits")
            {
                Assert.True(isAsked);
            }

            await scheduler.WhenIdle();

            // and nothing reported, no close told, its trace telling no report (debugging 13.6)
            Assert.Empty(reported);
            Assert.Empty(told);
            Assert.Empty(closes);
            Assert.Equal(ReadyState.Closed, client.ReadyState);
            Assert.Empty(traced);
            await acceptor.Stop();
        }
    }

    [Fact]
    public async Task Resets_an_ACCEPT_that_comes_once_its_connect_timed_out_and_tells_no_close()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var acceptor = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "acceptor" });
        var heard = new ConcurrentQueue<BrokerParcel>();

        acceptor.Message += (message) =>
        {
            heard.Enqueue(BrokerParcels.Read(message.Payload).Parcel!);
            message.Settle();
        };
        await acceptor.Start();
        await acceptor.Subscribe(["bead", "i", "acceptor"]);
        await acceptor.Subscribe(["bead", "s", "interop"]);

        // * the RESET of its pair refused, as any parcel of no connection may be
        var holding = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }))
        {
            RefusesKinds = new HashSet<byte> { BrokerParcelKinds.Reset },
        };
        await using var participant = new BrokerParticipant(holding, new BrokerParticipantOptions { Clock = clock, Scheduler = scheduler });
        await using var client = participant.Client();
        var reported = new ConcurrentQueue<string>();
        var told = new ConcurrentQueue<string>();
        var closes = new ConcurrentQueue<bool>();
        var traced = new ConcurrentQueue<(string? Report, long? Connection)>();

        participant.Error += (reason) =>
        {
            told.Enqueue(reason.Message);
        };
        participant.Debug += (traceEvent) =>
        {
            if (traceEvent.Event == "report")
            {
                traced.Enqueue((traceEvent.Report, traceEvent.Connection));
            }
        };
        client.Error += (reason) =>
        {
            reported.Enqueue(reason.Message);
        };
        client.Close += (isClean, _) =>
        {
            closes.Enqueue(isClean);
        };

        var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(1), CancellationToken = Cancelled });

        await BrokerPair.Until(
            () =>
            {
                return heard.Count == 1;
            },
            "its OPEN");

        var opener = heard.Single().Opener;

        // * its time out as its ACCEPT comes, its time first: the ACCEPT finds no connect, and the
        // participant answers it with a RESET of its pair (spec 15.18)
        await clock.UntilArmed(TimeSpan.FromSeconds(1), BrokerPair.Patience);
        await clock.Advance(TimeSpan.FromSeconds(1));
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        });
        await acceptor.Publish(new BrokerPublication
        {
            Topic = ["bead", "i", "ada"],
            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Accept, Opener = opener, Acceptor = AcceptorHalf, Sequence = 1, Id = "acceptor", Incarnation = 0xC0, Bound = 65_536 }),
        });
        await BrokerPair.Until(
            () =>
            {
                return !told.IsEmpty;
            },
            "its RESET refused");
        await scheduler.WhenIdle();

        Assert.Equal([(BrokerParcelKinds.Reset, opener, AcceptorHalf)], holding.Refused.Select((parcel) =>
        {
            return (parcel.Kind, parcel.Opener, parcel.Acceptor);
        }));

        // * its refusal reported by its participant, of no connection, as any parcel of none; its
        // client tells nothing (spec 15.1, 15.21)
        Assert.Empty(reported);
        Assert.Equal(["its broker refused a RESET: a PUBACK of 0x87, Not authorized"], told);
        Assert.Empty(closes);
        Assert.Equal(ReadyState.Closed, client.ReadyState);

        // and its trace tells that report alone, naming no connection (debugging 13.6)
        Assert.Equal([((string?)"its broker refused a RESET: a PUBACK of 0x87, Not authorized", (long?)null)], traced);
        await acceptor.Stop();
    }

    [Fact]
    public async Task Keeps_open_a_connect_whose_signal_the_listener_of_its_first_message_cancels_and_tells_no_close()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var acceptor = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "acceptor" });
        var heard = new ConcurrentQueue<BrokerParcel>();

        acceptor.Message += (message) =>
        {
            heard.Enqueue(BrokerParcels.Read(message.Payload).Parcel!);
            message.Settle();
        };
        await acceptor.Start();
        await acceptor.Subscribe(["bead", "i", "acceptor"]);
        await acceptor.Subscribe(["bead", "s", "interop"]);

        // * a RESET refused, so that one sent would be reported
        var holding = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }))
        {
            RefusesKinds = new HashSet<byte> { BrokerParcelKinds.Reset },
        };
        await using var participant = new BrokerParticipant(holding, new BrokerParticipantOptions { Scheduler = scheduler });
        await using var client = participant.Client();
        using var cancelling = new CancellationTokenSource();
        var reported = new ConcurrentQueue<string>();
        var told = new ConcurrentQueue<string>();
        var closes = new ConcurrentQueue<bool>();
        var traced = new ConcurrentQueue<string?>();
        var messages = new ConcurrentQueue<byte[]>();

        participant.Error += (reason) =>
        {
            told.Enqueue(reason.Message);
        };
        participant.Debug += (traceEvent) =>
        {
            if (traceEvent.Event == "report")
            {
                traced.Enqueue(traceEvent.Report);
            }
        };
        client.Error += (reason) =>
        {
            reported.Enqueue(reason.Message);
        };
        client.Close += (isClean, _) =>
        {
            closes.Enqueue(isClean);
        };

        // * its first message's listener cancels the connect that opened it
        client.Message += (message) =>
        {
            messages.Enqueue(message.Bytes.ToArray());
            cancelling.Cancel();
        };

        var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = cancelling.Token });

        await BrokerPair.Until(
            () =>
            {
                return heard.Count == 1;
            },
            "its OPEN");

        var opener = heard.Single().Opener;

        // * its ACCEPT, and a DATA behind it, heard before its connect returns, in one turn of its broker
        await broker.Turn(() =>
        {
            _ = acceptor.Publish(new BrokerPublication
            {
                Topic = ["bead", "i", "ada"],
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Accept, Opener = opener, Acceptor = AcceptorHalf, Sequence = 1, Id = "acceptor", Incarnation = 0xC0, Bound = 65_536 }),
            });
            _ = acceptor.Publish(new BrokerPublication
            {
                Topic = ["bead", "i", "ada"],
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Data, Opener = opener, Acceptor = AcceptorHalf, Sequence = 2, Carried = new byte[] { 0xA1, 0x16, 0x00, 0x02, 0, 0, 0, 1 } }),
            });
        });
        await connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Until(
            () =>
            {
                return messages.Count == 1 && cancelling.IsCancellationRequested;
            },
            "its first message heard, its signal cancelled");

        // * the cancel's callbacks run within it; then each turn they would post
        await Task.Yield();
        await scheduler.WhenIdle();

        // * its connect opened stays open: its token ended at its return (spec 15.15)
        Assert.Equal(ReadyState.Open, client.ReadyState);
        Assert.Single(messages);
        Assert.Empty(closes);
        Assert.Empty(reported);
        Assert.Empty(told);
        Assert.Empty(traced);
        Assert.Empty(holding.Refused);

        // and its peer hears no RESET
        Assert.Equal([BrokerParcelKinds.Open, BrokerParcelKinds.Ping], heard.Select((parcel) =>
        {
            return parcel.Kind;
        }));
        await acceptor.Stop();
    }

    [Fact]
    public async Task Keeps_a_connection_whose_parts_come_at_their_rate_past_the_grace_and_hands_their_envelope_on_whole()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var broker = new MemoryBroker(new MemoryBrokerOptions { Clock = clock });
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Clock = clock });
        await using var client = participant.Client();
        var told = new ConcurrentQueue<int>();
        var closes = new ConcurrentQueue<bool>();

        client.Message += (message) =>
        {
            told.Enqueue(message.Bytes.Length);
        };
        client.Close += (isClean, _) =>
        {
            closes.Enqueue(isClean);
        };

        var (acceptor, _, opener) = await AcceptedOf((broker, client), 65_536);

        Task<BrokerPublished> PartOf((ulong Sequence, int Length, bool IsLast) part)
        {
            return acceptor.Publish(new BrokerPublication
            {
                Topic = ["bead", "i", "ada"],
                Payload = BrokerParcels.Write(new BrokerParcel
                {
                    Kind = BrokerParcelKinds.Data,
                    Flags = part.IsLast ? (byte)0 : BrokerParcelFlags.More,
                    Opener = opener,
                    Acceptor = AcceptorHalf,
                    Sequence = part.Sequence,
                    Carried = new byte[part.Length],
                }),
            });
        }

        // * 2,600 bytes by the grace's end, owed by 10,833 ms at 240 bytes a second: not late, held on
        await PartOf((2, 1_300, false));
        await clock.UntilArmed(TimeSpan.FromSeconds(5), BrokerPair.Patience);
        await clock.Advance(TimeSpan.FromSeconds(4));
        await PartOf((3, 1_300, false));
        await BrokerPair.Until(
            () =>
            {
                return participant.Gauges().Counts["partsBytes"] == 2_600;
            },
            "its second part held");
        await clock.Advance(TimeSpan.FromSeconds(1));
        await clock.UntilArmed(TimeSpan.FromMilliseconds(5_833), BrokerPair.Patience);
        await PartOf((4, 1, true));
        await BrokerPair.Until(
            () =>
            {
                return !told.IsEmpty;
            },
            "its envelope told");
        Assert.Equal([2_601], told);
        Assert.Empty(closes);
        Assert.Equal(ReadyState.Open, client.ReadyState);
    }

    [Fact]
    public async Task Reports_its_link_given_up_on_once_its_reconnection_s_attempts_run_out()
    {
        var broker = new MemoryBroker();
        var memory = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var adapter = new CallingAdapter(memory);
        await using var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions { Delay = Immediately, MaximumAttempts = 2 },
        });
        var reported = new TaskCompletionSource<Exception>(TaskCreationOptions.RunContinuationsAsynchronously);

        participant.Error += (reason) =>
        {
            reported.TrySetResult(reason);
        };
        await participant.Start();

        // * its broker holds its id's link of another start already: each attempt is refused
        adapter.Refusing = true;
        memory.Lose();
        Assert.Equal("the link of ada went down, and 2 attempts did not bring it back", (await reported.Task.WaitAsync(BrokerPair.Patience, Cancelled)).Message);
        Assert.False(participant.IsLinked);
    }

    [Fact]
    public async Task Reports_its_reconnection_ended_once_its_signal_is_aborted()
    {
        var broker = new MemoryBroker();
        var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        using var cancelling = new CancellationTokenSource();
        await using var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions
            {
                Delay = new TransportClientReconnectDelay(TimeSpan.FromMinutes(1)),
                CancellationToken = cancelling.Token,
            },
        });
        var reported = new TaskCompletionSource<Exception>(TaskCreationOptions.RunContinuationsAsynchronously);

        participant.Error += (reason) =>
        {
            reported.TrySetResult(reason);
        };
        await participant.Start();

        // * each attempt is refused, and the wait before the next one is cut short
        await adapter.LoseThenStart();
        await cancelling.CancelAsync();
        Assert.Equal("the link of ada went down, and its reconnection ended: the reconnection was cancelled", (await reported.Task.WaitAsync(BrokerPair.Patience, Cancelled)).Message);
        Assert.False(participant.IsLinked);
    }

    // spec 1.4, 15.21
    [Fact]
    public async Task Refuses_a_fixed_reconnection_delay_out_of_bounds_as_it_is_built_and_ends_its_reconnection_reported_on_a_function_s_answer_out_of_bounds()
    {
        var broker = new MemoryBroker();
        var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });

        // * a fixed delay held as it is built, whether or not it reconnects
        foreach (var (delay, reconnects, written) in new[]
        {
            (TimeSpan.FromTicks(4_000), true, "0.4"),
            (TimeSpan.FromMilliseconds(2_147_483_648), true, "2147483648"),
            (Timeout.InfiniteTimeSpan, false, "infinite"),
        })
        {
            var refused = Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return new BrokerParticipant(adapter, new BrokerParticipantOptions
                {
                    Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(delay) },
                    Reconnects = reconnects,
                });
            });

            Assert.Equal($"a delay is 0 for at once, or a number of milliseconds from 1 to 2147483647, not {written} (Parameter 'Delay')", refused.Message);
        }

        Assert.False(adapter.IsLinked);

        // a function's answer held at each attempt: out of bounds, its reconnection ends, reported,
        // its refusal the report's inner exception
        await using var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions
            {
                Delay = new TransportClientReconnectDelay((_, _) =>
                {
                    return Timeout.InfiniteTimeSpan;
                }),
            },
        });
        var reported = Hearing(participant);

        await participant.Start();
        await adapter.LoseThenStart();
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty;
            },
            "its reconnection ended");
        await participant.Scheduler.WhenIdle();

        Assert.Equal(["the link of ada went down, and its reconnection ended: a delay is 0 for at once, or a number of milliseconds from 1 to 2147483647, not infinite (Parameter 'Delay')"], WordsOf(reported));
        Assert.IsType<ArgumentOutOfRangeException>(reported.Single().InnerException);
        Assert.False(participant.IsLinked);
    }

    // spec 15.21
    [Fact]
    public async Task Reconnects_without_end_when_given_a_delay_alone()
    {
        var broker = new MemoryBroker();
        var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var recording = new CallingAdapter(adapter);
        await using var participant = new BrokerParticipant(recording, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.FromMilliseconds(1)) },
        });
        var reported = Hearing(participant);

        await participant.Start();
        recording.Refusing = true;
        adapter.Lose();

        // * past the 5 attempts a transport client's reconnection makes when it names none
        await BrokerPair.Until(
            () =>
            {
                return StartsIn(recording) > 8;
            },
            "its attempts past five");
        Assert.Equal(([], false), (WordsOf(reported), participant.IsLinked));

        // its broker lets it through: linked again, by its own reconnection
        recording.Refusing = false;
        await BrokerPair.Until(
            () =>
            {
                return participant.IsLinked;
            },
            "linked again");
        Assert.Empty(reported);
    }

    // spec 15.21
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Ends_its_reconnection_by_the_first_to_come_of_its_signal_and_its_stop_the_stop_its_cause_only_where_it_came_first(bool isStopFirst)
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var broker = new MemoryBroker();
        var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var recording = new CallingAdapter(adapter);
        var tapped = new ConcurrentQueue<TimeSpan>();
        using var giving = new CancellationTokenSource();
        await using var participant = new BrokerParticipant(recording, new BrokerParticipantOptions
        {
            Clock = clock,
            Reconnect = new TransportClientReconnectOptions
            {
                CancellationToken = giving.Token,
                Delay = new TransportClientReconnectDelay(TimeSpan.FromSeconds(10)),
                Tap = (delay, _) =>
                {
                    tapped.Enqueue(delay);
                },
            },
        });
        var reported = Hearing(participant);

        await participant.Start();
        recording.Refusing = true;
        adapter.Lose();
        await BrokerPair.Until(() =>
        {
            return tapped.Count == 1;
        }, "its first wait told");
        var first = isStopFirst ? participant.Stop() : giving.CancelAsync();
        var second = isStopFirst ? giving.CancelAsync() : participant.Stop();

        await Task.WhenAll(first, second).WaitAsync(BrokerPair.Patience, Cancelled);
        await participant.Scheduler.WhenIdle();
        var ended = Assert.Single(reported);

        Assert.Equal("the link of ada went down, and its reconnection ended: the reconnection was cancelled", ended.Message);
        var cancelled = Assert.IsType<OperationCanceledException>(ended.InnerException);

        if (isStopFirst)
        {
            Assert.IsType<IOException>(cancelled.InnerException);
            Assert.Equal("the participant ada stopped", cancelled.InnerException?.Message);
        }
        else
        {
            Assert.DoesNotContain("the participant ada stopped", cancelled.ToString(), StringComparison.Ordinal);
        }
        Assert.Equal([TimeSpan.FromSeconds(10)], tapped);
    }

    [Fact]
    public async Task Ends_its_reconnection_at_once_as_it_is_stopped_in_a_wait_or_in_an_attempt_told_so_the_stop_its_cause()
    {
        // in a wait: on the test's clock, a delay of 10 s never advanced, its first attempt refused
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var broker = new MemoryBroker();
        var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var recording = new CallingAdapter(adapter);
        var tapped = new ConcurrentQueue<TimeSpan>();
        await using var participant = new BrokerParticipant(recording, new BrokerParticipantOptions
        {
            Clock = clock,
            Reconnect = new TransportClientReconnectOptions
            {
                Delay = new TransportClientReconnectDelay(TimeSpan.FromSeconds(10)),
                Tap = (delay, _) =>
                {
                    tapped.Enqueue(delay);
                },
            },
        });
        var reported = Hearing(participant);

        await participant.Start();
        recording.Refusing = true;
        adapter.Lose();
        await BrokerPair.Until(
            () =>
            {
                return tapped.Count == 1;
            },
            "its first wait told");

        // * its stop ends its link, the test's own among it: its broker would let it through now
        await participant.Stop();
        recording.Refusing = false;
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty;
            },
            "its reconnection ended");
        await participant.Scheduler.WhenIdle();

        // * ended at once, told once, the stop its cause, which a walk from its report reaches once
        Assert.Equal(["the link of ada went down, and its reconnection ended: the reconnection was cancelled"], WordsOf(reported));
        Assert.Equal(["the reconnection was cancelled", "the participant ada stopped"], CausesOf(reported.Single()));
        Assert.IsType<OperationCanceledException>(reported.Single().InnerException);
        Assert.IsType<IOException>(reported.Single().InnerException?.InnerException);
        Assert.Equal([TimeSpan.FromSeconds(10)], tapped);
        Assert.Equal(2, StartsIn(recording));
        Assert.Equal((false, false), (participant.IsLinked, adapter.IsLinked));

        // in an attempt: its attempt's start held, then its stop
        var bob = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" });
        var holding = new CallingAdapter(bob) { HoldsStart = 1 };
        var held = new ConcurrentQueue<TimeSpan>();
        await using var linking = new BrokerParticipant(holding, new BrokerParticipantOptions
        {
            Clock = clock,
            Reconnect = new TransportClientReconnectOptions
            {
                Delay = new TransportClientReconnectDelay(TimeSpan.FromSeconds(10)),
                Tap = (delay, _) =>
                {
                    held.Enqueue(delay);
                },
            },
        });
        var told = Hearing(linking);

        await linking.Start();
        bob.Lose();
        await BrokerPair.Until(
            () =>
            {
                return holding.Holding == 1;
            },
            "its attempt's start held");

        var stopping = linking.Stop();

        await Task.Delay(50, Cancelled);
        Assert.True(holding.Release());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Until(
            () =>
            {
                return !told.IsEmpty;
            },
            "its reconnection ended");
        await linking.Scheduler.WhenIdle();

        // * its attempt fails, and its reconnection ends at once, no wait told after it, the stop its
        // cause
        Assert.Equal(["the link of bob went down, and its reconnection ended: the reconnection was cancelled"], WordsOf(told));
        Assert.Equal(["the reconnection was cancelled", "the participant bob stopped"], CausesOf(told.Single()));
        Assert.Empty(held);
        Assert.Equal((false, false), (linking.IsLinked, bob.IsLinked));
    }

    // spec 15.21
    [Fact]
    public async Task Ends_its_reconnection_before_any_attempt_once_its_signal_is_aborted()
    {
        var broker = new MemoryBroker();
        var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var recording = new CallingAdapter(adapter);
        using var cancelling = new CancellationTokenSource();
        await using var participant = new BrokerParticipant(recording, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions { Delay = Immediately, CancellationToken = cancelling.Token },
        });
        var reported = Hearing(participant);

        await participant.Start();

        // * aborted before its link goes down, its broker letting it through
        await cancelling.CancelAsync();
        adapter.Lose();
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty;
            },
            "its reconnection ended");
        await participant.Scheduler.WhenIdle();

        Assert.Equal(["the link of ada went down, and its reconnection ended: the reconnection was cancelled"], WordsOf(reported));
        Assert.Equal(1, StartsIn(recording));
        Assert.False(participant.IsLinked);
    }

    // spec 15.21
    [Fact]
    public async Task Links_anew_at_its_next_start_once_its_reconnection_ended()
    {
        var broker = new MemoryBroker();
        var memory = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var adapter = new CallingAdapter(memory);
        await using var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions { Delay = Immediately, MaximumAttempts = 2 },
        });
        var reported = Hearing(participant);

        await participant.Start();

        var former = participant.Incarnation;

        // its broker holds its id's link of another start already, decided before the loss is heard
        adapter.Refusing = true;
        memory.Lose();
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty;
            },
            "given up on");
        Assert.Equal(["the link of ada went down, and 2 attempts did not bring it back"], WordsOf(reported));

        // its broker lets it through: it stays down until it is started
        adapter.Refusing = false;
        await participant.Scheduler.WhenIdle();
        Assert.False(participant.IsLinked);

        // * its next start links it anew, another incarnation, not the first start's outcome
        await participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal((true, true), (participant.IsLinked, memory.IsLinked));
        Assert.NotEqual(former, participant.Incarnation);
    }

    // spec 15.21
    [Fact]
    public async Task Reports_its_reconnection_ended_when_its_delay_function_or_its_tap_throws()
    {
        var broker = new MemoryBroker();
        var ada = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var bob = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" });
        var delayBroke = new InvalidOperationException("its delay broke");
        var tapBroke = new InvalidOperationException("its tap broke");
        await using var throwing = new BrokerParticipant(ada, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions
            {
                Delay = new TransportClientReconnectDelay((_, _) =>
                {
                    throw delayBroke;
                }),
            },
        });
        await using var tapping = new BrokerParticipant(bob, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions
            {
                Delay = Immediately,
                Tap = (_, _) =>
                {
                    throw tapBroke;
                },
            },
        });
        ConcurrentQueue<Exception>[] reported = [Hearing(throwing), Hearing(tapping)];

        await throwing.Start();
        await tapping.Start();
        await ada.LoseThenStart();
        await bob.LoseThenStart();
        await BrokerPair.Until(
            () =>
            {
                return reported.All((each) =>
                {
                    return !each.IsEmpty;
                });
            },
            "each reconnection ended");
        await throwing.Scheduler.WhenIdle();
        await tapping.Scheduler.WhenIdle();

        // * each told once, what it threw inside
        Assert.Equal(
            [["the link of ada went down, and its reconnection ended: its delay broke"], ["the link of bob went down, and its reconnection ended: its tap broke"]],
            reported.Select(WordsOf));
        Assert.Same(delayBroke, Assert.IsType<InvalidOperationException>(reported[0].Single().InnerException).InnerException);
        Assert.Same(tapBroke, reported[1].Single().InnerException);
        Assert.Equal((false, false), (throwing.IsLinked, tapping.IsLinked));
    }

    // spec 1.4
    [Fact]
    public async Task Takes_a_turn_of_its_platform_between_two_attempts_at_a_delay_of_0_over_an_adapter_that_refuses_its_start_at_once()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker();
        var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var refusing = new CallingAdapter(adapter) { Starts = 1 };
        // the starts asked of its broker as a turn queued at its first wait ran
        int? ranAt = null;
        await using var participant = new BrokerParticipant(refusing, new BrokerParticipantOptions
        {
            Scheduler = scheduler,
            Reconnect = new TransportClientReconnectOptions
            {
                Delay = Immediately,
                MaximumAttempts = 3,
                Tap = (_, attempt) =>
                {
                    // * a turn queued on the scheduler its loop runs on, as its first wait is told
                    if (attempt == 1)
                    {
                        scheduler.Post(() =>
                        {
                            ranAt = StartsIn(refusing);
                        });
                    }
                },
            },
        });
        var reported = Hearing(participant);

        await participant.Start();
        adapter.Lose();
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty;
            },
            "its attempts spent");
        await scheduler.WhenIdle();

        // * that turn ran before its second attempt
        Assert.Equal(2, ranAt);
        Assert.Equal(["the link of ada went down, and 3 attempts did not bring it back"], WordsOf(reported));
    }

    [Fact]
    public async Task Fails_a_link_its_stop_meets_as_it_connects_at_its_start_or_as_it_links_anew_and_stops_its_adapter_once_that_start_settles_nothing_left_subscribed_spec_15_21()
    {
        var broker = new MemoryBroker();
        var peer = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" });

        await peer.Start();

        // at its start: held, then two stops, neither settled while it runs
        var ada = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var holding = new CallingAdapter(ada) { HoldsStart = 0 };
        var participant = new BrokerParticipant(holding);
        var links = LinksOf(participant);
        var starting = participant.Start();

        await BrokerPair.Until(
            () =>
            {
                return holding.Holding == 1;
            },
            "its start held");

        Task[] stops = [participant.Stop(), participant.Stop()];

        await Task.Delay(50, Cancelled);
        Assert.DoesNotContain(stops, (stop) =>
        {
            return stop.IsCompleted;
        });
        Assert.Equal(["start"], holding.Calls);
        Assert.True(holding.Release());
        await Task.WhenAll(stops).WaitAsync(BrokerPair.Patience, Cancelled);

        // * its start fails, stopped as it started, and its adapter stops once that start settled
        Assert.Equal("the participant ada stopped as it started", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        Assert.Equal(["start", "stop"], holding.Calls);
        Assert.Equal((false, false), (participant.IsLinked, ada.IsLinked));
        Assert.Equal(["stopped"], links);
        Assert.Equal(BrokerPublished.NoSubscriber, await peer.Publish(new BrokerPublication { Topic = ["bead", "i", "ada"], Payload = (byte[])[0xB1] }));

        // * with no turn between them: its posted turn may link it whole before its stop is marked,
        // so its start's outcome is not pinned, but nothing outlives its stop
        var cy = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "cy" });
        var racing = new BrokerParticipant(cy);
        var raced = LinksOf(racing);
        var racingStart = racing.Start();

        _ = racing.Stop();
        await racing.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
        await Task.WhenAny(racingStart).WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal((false, false), (racing.IsLinked, cy.IsLinked));
        Assert.Equal(BrokerPublished.NoSubscriber, await peer.Publish(new BrokerPublication { Topic = ["bead", "i", "cy"], Payload = (byte[])[0xB1] }));
        Assert.Equal(["stopped"], raced.SkipWhile((state) =>
        {
            return state != "stopped";
        }));

        // as it links anew, at a delay of 0 with a tap: its attempt's start held, then its stop
        var bob = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" });
        var anew = new CallingAdapter(bob) { HoldsStart = 1 };
        var tapped = new ConcurrentQueue<TimeSpan>();
        var linking = new BrokerParticipant(anew, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions
            {
                Delay = Immediately,
                Tap = (delay, _) =>
                {
                    tapped.Enqueue(delay);
                },
            },
        });
        var reported = Hearing(linking);

        await linking.Start();
        bob.Lose();
        await BrokerPair.Until(
            () =>
            {
                return anew.Holding == 1;
            },
            "its attempt's start held");

        var stopping = linking.Stop();

        await Task.Delay(50, Cancelled);
        Assert.False(stopping.IsCompleted);
        Assert.Equal(["start", "subscribe bead/i/bob", "start"], anew.Calls);
        Assert.True(anew.Release());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty;
            },
            "its reconnection ended");
        await linking.Scheduler.WhenIdle();

        // * its attempt fails, and its reconnection ends at once, no wait told after it
        Assert.Equal(["the link of bob went down, and its reconnection ended: the reconnection was cancelled"], WordsOf(reported));
        Assert.Empty(tapped);
        Assert.Equal(["start", "subscribe bead/i/bob", "start", "stop"], anew.Calls);
        Assert.Equal((false, false), (linking.IsLinked, bob.IsLinked));
        Assert.Equal(BrokerPublished.NoSubscriber, await peer.Publish(new BrokerPublication { Topic = ["bead", "i", "bob"], Payload = (byte[])[0xB1] }));
    }

    [Fact]
    public async Task Serves_its_names_again_once_its_link_connects_anew_its_former_peers_reset()
    {
        await using var pair = await BrokerPair.Of();
        await using var first = await pair.Connect();
        var former = pair.ServerParticipant.Incarnation;

        pair.ServerAdapter.Lose();

        // * its connection closed, unclean; its name held again, by another incarnation
        await BrokerPair.Until(
            () =>
            {
                return first.ReadyState == ReadyState.Closed && pair.ServerParticipant.IsLinked && pair.Server.Gauges().Counts["names"] == 1;
            },
            "its connection closed, and its name held again");
        Assert.NotEqual(former, pair.ServerParticipant.Incarnation);

        await using var second = await pair.Connect();

        Assert.Equal(["type=BROKER;participant=client;ordinal=2"], pair.Server.Clients.Select((client) =>
        {
            return client.ConnectionHandle;
        }));
    }

    [Fact]
    public async Task Reports_what_reaches_a_name_but_a_parcel_and_an_OPEN_that_does_not_read_and_drops_in_silence_any_other_parcel_there_a_parcel_at_its_inbox_that_names_no_connection_and_anything_but_a_GONE_at_a_departure()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = await pair.Connect();
        var tester = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "tester" });
        var heard = new ConcurrentQueue<byte[]>();
        var reported = new ConcurrentQueue<string>();
        var told = new ConcurrentQueue<(string Message, string? ConnectionHandle)>();
        const ulong Half = 0xA1_00_00_00_00_00_00_01;

        tester.Message += (message) =>
        {
            heard.Enqueue(message.Payload.ToArray());
            message.Settle();
        };
        pair.ServerParticipant.Error += (reason) =>
        {
            reported.Enqueue(reason.Message);
        };
        pair.Server.Error += (reason, connectionHandle) =>
        {
            told.Enqueue((reason.Message, connectionHandle));
        };
        await tester.Start();
        await tester.Subscribe(["bead", "i", "tester"]);

        // an OPEN of a layout to come whose id runs past its bytes, and one whose kept byte is not 0
        var cut = BrokerParcels.Encode(new BrokerParcel { Layout = 0xB2, Kind = BrokerParcelKinds.Open, Opener = Half, Sequence = 1, Id = "tester", Bound = 65_536 })[..31];
        var kept = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = Half, Sequence = 1, Id = "tester", Incarnation = 0xC0, Bound = 65_536 });
        var ping = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Ping, Opener = Half, Acceptor = Half, Sequence = 2 });
        var unread = ping.ToArray();

        kept[3] = 1;
        unread[3] = 1;

        foreach (var payload in new[] { (byte[])[0xB1], cut, kept, ping, unread })
        {
            await tester.Publish(new BrokerPublication { Topic = ["bead", "s", "interop"], Payload = payload });
        }

        // at its inbox, an ACCEPT of a layout to come and a parcel that does not read, naming no pair
        foreach (var payload in new[] { BrokerParcels.Encode(new BrokerParcel { Layout = 0xB2, Kind = BrokerParcelKinds.Accept, Opener = Half, Acceptor = Half, Sequence = 1 }), unread })
        {
            await tester.Publish(new BrokerPublication { Topic = ["bead", "i", "server"], Payload = payload });
        }

        // at a departure it subscribes, no parcel and a parcel but a GONE
        foreach (var payload in new[] { (byte[])[0xB1], ping })
        {
            await tester.Publish(new BrokerPublication { Topic = ["bead", "d", "client"], Payload = payload });
        }

        await pair.Scheduler.WhenIdle();

        string[] reports =
        [
            "a message to the name interop is no parcel: 1 byte, under a parcel's 28",
            "an OPEN to the name interop does not read, dropped: an OPEN whose id runs past its bytes",
            "an OPEN to the name interop does not read, dropped: a kept byte that is not 0",
        ];

        // * each reported by its participant, and by its server transport with no handle
        Assert.Equal(reports, reported);
        Assert.Equal(reports.Select((message) =>
        {
            return (message, (string?)null);
        }), told);
        Assert.Equal((0, ReadyState.Open, 1), (heard.Count, client.ReadyState, pair.Server.Clients.Count));
    }

    // spec 15.1
    [Fact]
    public async Task Drops_what_an_error_listener_throws_the_next_error_listener_told_and_the_participant_goes_on()
    {
        await using var pair = await BrokerPair.Of();
        var tester = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "tester" });
        var heard = new ConcurrentQueue<string>();

        pair.ClientParticipant.Error += (_) =>
        {
            throw new InvalidOperationException("an error listener that throws");
        };
        pair.ClientParticipant.Error += (reason) =>
        {
            heard.Enqueue(reason.Message);
        };
        await tester.Start();

        // a report of its own: a message that is no parcel
        await tester.Publish(new BrokerPublication { Topic = ["bead", "i", "client"], Payload = (byte[])[0xB1] });
        await pair.Scheduler.WhenIdle();

        // * it takes the next parcel: the ACCEPT that opens its connection
        await using var client = await pair.Connect();

        // the report told the next listener once, the throw of the first told to none
        Assert.Equal(ReadyState.Open, client.ReadyState);
        Assert.Equal(["a message to the inbox of client is no parcel: 1 byte, under a parcel's 28"], heard);
    }

    // debugging 13.6
    [Fact]
    public async Task Tells_what_a_debug_listener_throws_by_its_own_error_alone_and_what_it_reports_by_its_servers_transport_after_it()
    {
        await using var pair = await BrokerPair.Of();
        var tester = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "tester" });
        var heard = new ConcurrentQueue<string>();
        var thrown = 0;

        pair.Server.Error += (reason, _) =>
        {
            heard.Enqueue($"server: {reason.Message}");
        };
        pair.ServerParticipant.Error += (reason) =>
        {
            heard.Enqueue($"participant: {reason.Message}");
        };
        pair.ServerParticipant.Debug += (_) =>
        {
            if (Interlocked.Exchange(ref thrown, 1) == 0)
            {
                throw new InvalidOperationException("a debug listener that throws");
            }
        };
        await tester.Start();
        await tester.Publish(new BrokerPublication { Topic = ["bead", "i", "server"], Payload = (byte[])[0xB1] });
        await BrokerPair.Until(
            () =>
            {
                return heard.Any((line) =>
                {
                    return line.StartsWith("server: a message", StringComparison.Ordinal);
                });
            },
            "its report, by its server's transport");
        await pair.Scheduler.WhenIdle();

        Assert.Equal(
            [
                "participant: a debug listener that throws",
                "participant: a message to the inbox of server is no parcel: 1 byte, under a parcel's 28",
                "server: a message to the inbox of server is no parcel: 1 byte, under a parcel's 28",
            ],
            heard);
    }

    // spec 15.12.17, 15.23.5
    [Fact]
    public async Task Holds_what_comes_for_a_paused_connection_in_order_and_loses_it_alone_past_maximumHeldEnvelopeBytes()
    {
        var (connections, peer) = await HeldConnectionsOf((new BrokerParticipantOptions { MaximumHeldEnvelopeBytes = 100 }, 2));
        var (held, other) = (connections[0], connections[1]);

        // * held while paused, in order, its link reading on for the other connection
        held.Client.Pause();
        await held.Send(DataOf(1, 40));
        await held.Send(DataOf(2, 40));
        await other.Send(DataOf(9));
        await BrokerPair.Until(
            () =>
            {
                return other.Told.Count == 1;
            },
            "the other connection told what came for it");
        await peer.Settled();

        Assert.Empty(held.Told);
        Assert.Equal([9], other.FirstBytes);

        held.Client.Resume();
        await BrokerPair.Until(
            () =>
            {
                return held.Told.Count == 2;
            },
            "what it held told once resumed");

        Assert.Equal([1, 2], held.FirstBytes);

        // * past what one connection may hold: that connection lost, a CLOSE of 4000, and no other
        held.Client.Pause();
        peer.Heard.Clear();
        await held.Send(DataOf(3, 40));
        await held.Send(DataOf(4, 40));
        await held.Send(DataOf(5, 40));
        await BrokerPair.Until(
            () =>
            {
                return !held.Closes.IsEmpty;
            },
            "the held connection lost");
        await other.Send(DataOf(10));
        await BrokerPair.Until(
            () =>
            {
                return other.Told.Count == 2;
            },
            "the other connection told what came for it");

        Assert.Equal([false], held.Closes);
        Assert.Equal(ReadyState.Closed, held.Client.ReadyState);
        Assert.Equal([(BrokerParcelKinds.Close, (int?)4000)], peer.Heard.Select((parcel) =>
        {
            return (parcel.Kind, parcel.Code);
        }));
        Assert.Equal(["the connection to acceptor is closed with 4000: what it holds for its router, paused, would pass maximumHeldEnvelopeBytes, 100 bytes"], held.Reported);
        Assert.Equal([9, 10], other.FirstBytes);
        Assert.Equal((0, ReadyState.Open), (other.Closes.Count, other.Client.ReadyState));
        Assert.Equal(
            "MaximumHeldEnvelopeBytes is a whole number above 0, not 0 (Parameter 'MaximumHeldEnvelopeBytes')",
            Assert.Throws<ArgumentOutOfRangeException>(() =>
            {
                return new BrokerParticipant(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "bob" }), new BrokerParticipantOptions { MaximumHeldEnvelopeBytes = 0 });
            }).Message);

        await peer.DisposeAsync();
    }

    [Fact]
    public async Task Writes_1_byte_for_a_maximumHeldEnvelopeBytes_of_1()
    {
        var (connections, peer) = await HeldConnectionsOf((new BrokerParticipantOptions { MaximumHeldEnvelopeBytes = 1 }, 1));
        var held = connections[0];

        held.Client.Pause();
        await held.Send(DataOf(1, 2));
        await BrokerPair.Until(
            () =>
            {
                return !held.Closes.IsEmpty;
            },
            "the held connection lost");

        Assert.Equal(["the connection to acceptor is closed with 4000: what it holds for its router, paused, would pass maximumHeldEnvelopeBytes, 1 byte"], held.Reported);

        await peer.DisposeAsync();
    }

    // spec 15.12.17, 15.23.5
    [Fact]
    public async Task A_resume_with_a_hand_already_queued_keeps_the_order_of_what_is_held()
    {
        var (connections, peer) = await HeldConnectionsOf((new BrokerParticipantOptions(), 1));
        var held = connections[0];

        held.Client.Pause();
        await held.Send(DataOf(1));
        await peer.Settled();

        // * the next one's hand queued ahead of the resume's release: held behind what is held
        var sending = held.Send(DataOf(2));

        held.Client.Resume();
        await sending;
        await held.Send(DataOf(3));
        await BrokerPair.Until(
            () =>
            {
                return held.Told.Count == 3;
            },
            "each told once resumed");

        Assert.Equal([1, 2, 3], held.FirstBytes);

        await peer.DisposeAsync();
    }

    // spec 15.12.17, 15.21
    [Fact]
    public async Task A_CLOSE_behind_held_envelopes_comes_after_them_and_a_RESET_drops_them()
    {
        var (connections, peer) = await HeldConnectionsOf((new BrokerParticipantOptions(), 2));
        var (closing, reset) = (connections[0], connections[1]);

        // * a CLOSE that comes while anything is held waits behind it
        closing.Client.Pause();
        await closing.Send(DataOf(1));
        await closing.Send(new BrokerParcel { Kind = BrokerParcelKinds.Close, Code = 1000 });
        await peer.Settled();

        Assert.Equal((0, 0, ReadyState.Open), (closing.Told.Count, closing.Closes.Count, closing.Client.ReadyState));

        // nothing comes after a CLOSE: a DATA behind it dropped, and nothing of this side's goes
        peer.Heard.Clear();
        await closing.Send(DataOf(9));
        await closing.Client.Send(new TransportMessage(new byte[] { 0xA1, 0x16 }, false));
        await peer.Settled();

        Assert.Empty(peer.Heard);

        closing.Client.Resume();
        await BrokerPair.Until(
            () =>
            {
                return !closing.Closes.IsEmpty;
            },
            "its close told once what it held was");

        Assert.Equal([1], closing.FirstBytes);
        Assert.Equal([true], closing.Closes);
        Assert.Equal(ReadyState.Closed, closing.Client.ReadyState);

        // * a RESET ends it at once, whatever its order, what is held lost with it
        reset.Client.Pause();
        await reset.Send(DataOf(2));
        await reset.Send(new BrokerParcel { Kind = BrokerParcelKinds.Reset });
        await BrokerPair.Until(
            () =>
            {
                return !reset.Closes.IsEmpty;
            },
            "its RESET ends it at once");

        Assert.Equal([false], reset.Closes);
        Assert.Equal(ReadyState.Closed, reset.Client.ReadyState);

        reset.Client.Resume();
        await peer.Settled();

        Assert.Empty(reset.Told);

        await peer.DisposeAsync();
    }

    // spec 15.23.4, 15.23.5
    [Fact]
    public async Task One_connection_held_to_its_bound_fails_the_parts_of_no_other_connection()
    {
        var (connections, peer) = await HeldConnectionsOf(
            (new BrokerParticipantOptions { HeldBytesBudget = 2_048 }, 2),
            new BrokerTransportClientOptions { MaximumUnsentBytes = 65_536 });
        var (held, other) = (connections[0], connections[1]);

        // * past the budget of the parts, held whole: charged to none of it
        held.Client.Pause();

        foreach (var value in new byte[] { 1, 2, 3 })
        {
            await held.Send(DataOf(value, 1_000));
        }

        await peer.Settled();

        // the other's envelope in two parts of 600 bytes, under the budget alone
        await other.Send(DataOf(7, 600) with { Flags = BrokerParcelFlags.More });
        await other.Send(DataOf(8, 600));
        await BrokerPair.Until(
            () =>
            {
                return !other.Told.IsEmpty;
            },
            "the other's envelope told whole");

        Assert.Equal([1_200], other.Told.Select((told) =>
        {
            return told.Length;
        }));
        Assert.Empty(other.Closes);
        Assert.Equal((0, 0, ReadyState.Open), (held.Told.Count, held.Closes.Count, held.Client.ReadyState));

        held.Client.Resume();
        await BrokerPair.Until(
            () =>
            {
                return held.Told.Count == 3;
            },
            "what it held told once resumed");

        Assert.Equal([1, 2, 3], held.FirstBytes);

        await peer.DisposeAsync();
    }

    // ── A stop in place, its next link, and a dispose (spec 15.21) ──────────────────────────────

    // a server's transport serving interop over the broker, started, and its participant
    private static async Task<(BrokerParticipant Participant, BrokerTransportServer Server)> ServingOf(MemoryBroker broker)
    {
        var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });

        await server.Start();

        return (participant, server);
    }

    // stops the participant, whose adapter holds each stop, once that stop is held
    private static async Task StoppedOf((BrokerParticipant Participant, CallingAdapter Holding) stopped)
    {
        var stopping = stopped.Participant.Stop();

        await BrokerPair.Until(
            () =>
            {
                return stopped.Holding.Stopping == 1;
            },
            "its adapter's stop held");
        Assert.True(stopped.Holding.ReleaseStop());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
    }

    [Fact]
    public async Task Stops_in_place_and_starts_again_as_another_incarnation_its_server_transports_names_served_again_and_its_listeners_kept_no_will_gone_spec_15_21()
    {
        await using var pair = await BrokerPair.Of();
        var watching = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "watching" });
        var departed = new ConcurrentQueue<BrokerMessage>();

        watching.Message += (message) =>
        {
            departed.Enqueue(message);
            message.Settle();
        };
        await watching.Start();
        await watching.Subscribe(["bead", "d", "server"]);

        await using var client = await pair.Connect();
        var closes = new ConcurrentQueue<(bool IsClean, bool IsQuick)>();
        var links = LinksOf(pair.ServerParticipant);
        var reported = Hearing(pair.ServerParticipant);
        var former = pair.ServerParticipant.Incarnation;

        client.Close += (isClean, isQuick) =>
        {
            closes.Enqueue((isClean, isQuick));
        };
        await pair.ServerParticipant.Stop();

        // * each connection closed with a CLOSE of 1001, unclean at both ends, its link ended, its
        // name held no more, its server's transport kept
        await BrokerPair.Until(
            () =>
            {
                return closes.Count == 1;
            },
            "its client told its close");
        Assert.Equal([(false, false)], closes);
        Assert.Equal([false], pair.Closed.Select((closed) =>
        {
            return closed.IsClean;
        }));
        Assert.Equal((false, false), (pair.ServerParticipant.IsLinked, pair.ServerAdapter.IsLinked));
        Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
        Assert.Empty(pair.ServerParticipant.Names);
        Assert.Equal(ReadyState.Open, pair.Server.ReadyState);

        // * its next start: another incarnation, its name served again, each listener kept
        await pair.ServerParticipant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.True(pair.ServerParticipant.IsLinked);
        Assert.NotEqual(former, pair.ServerParticipant.Incarnation);
        await BrokerPair.Until(
            () =>
            {
                return pair.Server.Gauges().Counts["names"] == 1;
            },
            "its name served again");

        await using var again = await pair.Connect();

        Assert.Equal(ReadyState.Open, again.ReadyState);
        Assert.Equal(["stopped", "up"], links);
        Assert.Empty(reported);
        await pair.Scheduler.WhenIdle();
        Assert.Empty(departed);
        await watching.Stop();
    }

    [Fact]
    public async Task Refuses_a_start_while_its_stop_is_under_way_and_links_anew_at_a_start_a_connect_or_a_server_s_start_once_that_stop_settled_spec_15_21()
    {
        var broker = new MemoryBroker();
        var (serving, server) = await ServingOf(broker);
        var ada = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var holding = new CallingAdapter(ada) { HoldsStops = true };
        var participant = new BrokerParticipant(holding);

        await participant.Start();

        var incarnations = new List<UInt128> { participant.Incarnation };

        // * a start while its stop is under way: its application's misuse, refused
        var stopping = participant.Stop();

        await BrokerPair.Until(
            () =>
            {
                return holding.Stopping == 1;
            },
            "its adapter's stop held");
        Assert.Equal("the participant ada is stopping", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return participant.Start();
        })).Message);

        // * a connect while its stop is under way fails, as one that stop overtook does
        Assert.Equal("the participant ada stopped as it connected", (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return participant.Client().Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled }).WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        Assert.True(holding.ReleaseStop());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.False(participant.IsLinked);

        // * a connect once that stop settled, then a stop before the link it asked settled: that stop
        // ends what the connect would link, the connect failing at once
        holding.HoldingStarts = true;

        var connecting = participant.Client().Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        await BrokerPair.Until(
            () =>
            {
                return holding.Holding == 1;
            },
            "the start it asked held");

        var overtaking = participant.Stop();
        var overtaken = await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        });

        // * the stop's failure, with no cause, as on every side
        Assert.Equal(("the participant ada stopped as it connected", null), (overtaken.Message, overtaken.InnerException));
        holding.HoldingStarts = false;
        Assert.True(holding.Release());
        await BrokerPair.Until(
            () =>
            {
                return holding.Stopping == 1;
            },
            "its adapter's stop held");
        Assert.True(holding.ReleaseStop());
        await overtaking.WaitAsync(BrokerPair.Patience, Cancelled);
        await participant.Scheduler.WhenIdle();
        Assert.False(participant.IsLinked);

        // * once that stop settled, a start links it anew
        await participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.True(participant.IsLinked);
        incarnations.Add(participant.Incarnation);

        // * so does a client's connect over it
        await StoppedOf((participant, holding));
        await participant.Client().Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled }).WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.True(participant.IsLinked);
        incarnations.Add(participant.Incarnation);

        // * and a server's start over it
        await StoppedOf((participant, holding));

        var own = participant.Server(new BrokerTransportServerOptions { Names = ["own"] });

        await own.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.True(participant.IsLinked);
        Assert.Equal(["own"], participant.Names);
        incarnations.Add(participant.Incarnation);
        Assert.Equal(4, incarnations.Distinct().Count());

        var disposing = participant.DisposeAsync().AsTask();

        await BrokerPair.Until(
            () =>
            {
                return holding.Stopping == 1;
            },
            "its adapter's stop held");
        Assert.True(holding.ReleaseStop());
        await disposing.WaitAsync(BrokerPair.Patience, Cancelled);
        await server.DisposeAsync();
        await serving.DisposeAsync();
    }

    [Fact]
    public async Task Refuses_a_start_once_disposed_lets_its_adapter_go_and_disposes_once_stopping_it_first_spec_15_21()
    {
        var broker = new MemoryBroker();
        var ada = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var recording = new CallingAdapter(ada);
        var participant = new BrokerParticipant(recording);
        var links = LinksOf(participant);

        await participant.Start();

        // its messages and its link's loss
        Assert.Equal(2, recording.Listening);

        // * two disposes: one stop of its adapter, then its listeners let go of, once
        await Task.WhenAll(participant.DisposeAsync().AsTask(), participant.DisposeAsync().AsTask()).WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(["start", "subscribe bead/i/ada", "stop"], recording.Calls);
        Assert.Equal(0, recording.Listening);
        Assert.Equal((false, false), (participant.IsLinked, ada.IsLinked));

        // * a start once disposed: its application's misuse, refused before anything moves
        Assert.Equal("the participant ada is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return participant.Start();
        })).Message);

        // * a stop or a dispose after it settles with it, nothing asked of its adapter, nothing told
        await participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
        await participant.DisposeAsync();
        await participant.Scheduler.WhenIdle();
        Assert.Equal(3, recording.Calls.Count);
        Assert.Equal(["up", "stopped"], links);
    }

    // decision 0003
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Asks_its_adapter_once_for_a_stop_or_a_dispose_its_adapter_makes_of_it_meanwhile_every_one_settling(bool isDisposed)
    {
        var broker = new MemoryBroker();
        var calling = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        await using var participant = new BrokerParticipant(calling);
        var isWithin = false;
        Task? within = null;

        await participant.Server(new BrokerTransportServerOptions { Names = ["interop"] }).Start().WaitAsync(BrokerPair.Patience, Cancelled);

        var before = calling.Calls.Count;

        calling.AtUnsubscribe = () =>
        {
            // ! once alone, and set first: with nothing kept, each would make another
            if (!isWithin)
            {
                isWithin = true;
                within = End();
            }
        };

        await End().WaitAsync(BrokerPair.Patience, Cancelled);
        await Assert.IsAssignableFrom<Task>(within).WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(["unsubscribe bead/s/interop", "stop"], CallsSince((calling, before)));

        Task End()
        {
            return isDisposed ? participant.DisposeAsync().AsTask() : participant.Stop();
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Refuses_a_start_made_within_its_stop_by_its_adapter_as_a_name_is_let_go_or_by_a_listener_told_of_a_close_spec_15_21(bool isClose)
    {
        var broker = new MemoryBroker();
        var calling = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        await using var participant = new BrokerParticipant(calling);
        await using var peer = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" }));
        var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var opened = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task? within = null;

        server.Connection += (_) =>
        {
            opened.TrySetResult();
        };
        await server.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        await peer.Client().Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled }).WaitAsync(BrokerPair.Patience, Cancelled);
        // * its peer is connected at the ACCEPT, before this side holds the connection open: a stop
        // between the two tells no close
        await opened.Task.WaitAsync(BrokerPair.Patience, Cancelled);

        var before = calling.Calls.Count(IsStart);

        if (isClose)
        {
            server.Close += (_, _) =>
            {
                within ??= participant.Start();
            };
        }
        else
        {
            calling.AtUnsubscribe = () =>
            {
                within ??= participant.Start();
            };
        }

        await participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);

        var refused = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return Assert.IsAssignableFrom<Task>(within).WaitAsync(BrokerPair.Patience, Cancelled);
        });

        Assert.Equal("the participant ada is stopping", refused.Message);
        Assert.Equal((false, before), (participant.IsLinked, calling.Calls.Count(IsStart)));

        static bool IsStart(string call)
        {
            return call == "start";
        }
    }

    // spec 15.21
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Lets_a_start_be_made_once_a_stop_of_it_settled_its_adapter_throwing_at_once_as_a_parcel_of_that_stop_is_handed_to_it(bool isLinkingAnew)
    {
        var broker = new MemoryBroker();
        var memory = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var calling = new CallingAdapter(memory);
        var asking = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" }));
        await using var participant = new BrokerParticipant(calling, new BrokerParticipantOptions { Reconnect = new TransportClientReconnectOptions { Delay = Immediately } });
        await using var peer = new BrokerParticipant(asking);
        var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var opened = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var thrown = 0;

        server.Connection += (_) =>
        {
            opened.TrySetResult();
        };
        await server.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        await peer.Start().WaitAsync(BrokerPair.Patience, Cancelled);

        // * its CLOSE handed over by a link that is up; by one that comes up, the REFUSE of an OPEN
        // held, its broker's word on its name awaited
        if (isLinkingAnew)
        {
            calling.HoldsNames = true;
            memory.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return calling.NameAnswers.Count == 1;
                },
                "its name asked again");
            calling.HoldsNames = false;
        }

        var before = asking.Calls.Count;
        var connecting = peer.Client().Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        if (isLinkingAnew)
        {
            await BrokerPair.Until(
                () =>
                {
                    return asking.Calls.Count > before;
                },
                "its OPEN");
            await broker.Turn(() =>
            {
            });
        }
        else
        {
            // ! its third leg read: a half-open connection is sent no CLOSE
            await opened.Task.WaitAsync(BrokerPair.Patience, Cancelled);
        }

        calling.AtPublish = () =>
        {
            Interlocked.Increment(ref thrown);

            throw new IOException("no publish");
        };

        var stopping = participant.Stop();

        // ! at least one: the PONG its third leg asks goes after `Connection` is told, so it may throw too
        await BrokerPair.Until(
            () =>
            {
                return Volatile.Read(ref thrown) >= 1;
            },
            "its parcel");
        _ = calling.GrantName();
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        calling.AtPublish = null;
        await participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.True(participant.IsLinked);
        await peer.DisposeAsync().AsTask().WaitAsync(BrokerPair.Patience, Cancelled);
        await connecting.ContinueWith(static (_) => { }, Cancelled, TaskContinuationOptions.None, TaskScheduler.Default);
    }

    // decision 0003
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Gives_what_its_adapter_s_stop_fails_with_by_a_stop_and_by_a_dispose_each_time(bool isDisposed)
    {
        var calling = new CallingAdapter(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "ada" })) { StopFailure = new IOException("no stop") };
        var participant = new BrokerParticipant(calling);

        await participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);

        foreach (var ending in new[] { End(), End() })
        {
            Assert.Equal("no stop", (await Assert.ThrowsAsync<IOException>(() =>
            {
                return ending.WaitAsync(BrokerPair.Patience, Cancelled);
            })).Message);
        }

        Task End()
        {
            return isDisposed ? participant.DisposeAsync().AsTask() : participant.Stop();
        }
    }

    [Fact]
    public async Task Attributes_to_its_stop_what_that_stop_ended_though_a_start_follows_it_at_once_and_lets_the_next_link_stand_spec_15_21()
    {
        var broker = new MemoryBroker();
        var (serving, server) = await ServingOf(broker);
        var ada = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var holding = new CallingAdapter(ada) { HoldsStart = 1 };
        var participant = new BrokerParticipant(holding, new BrokerParticipantOptions { Reconnects = false });
        var reported = Hearing(participant);
        var waiting = participant.Client();
        var again = participant.Client();

        await again.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        ada.Lose();
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty && again.ReadyState == ReadyState.Closed;
            },
            "its link down, its client closed");

        // a link's start, a connect awaiting it and a client's reconnection in flight, its start held
        var starting = participant.Start();

        await BrokerPair.Until(
            () =>
            {
                return holding.Holding == 1;
            },
            "its start held");

        var connecting = waiting.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        var reconnecting = again.Reconnect(new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.FromSeconds(60)) });

        await participant.Scheduler.WhenIdle();

        var stopping = participant.Stop();

        // * the connect and the reconnection end at once, its start held still
        await BrokerPair.Until(
            () =>
            {
                return connecting.IsCompleted && reconnecting.IsCompleted;
            },
            "each ended");
        Assert.True(holding.Release());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);

        // ! a start, with no turn between it and the stop's end
        var restarting = participant.Start();

        await BrokerPair.Until(
            () =>
            {
                return holding.Holding == 1;
            },
            "its next start held");
        Assert.True(holding.Release());
        await restarting.WaitAsync(BrokerPair.Patience, Cancelled);

        // * each told as the stop's, though a start followed it at once
        Assert.Equal("the participant ada stopped as it started", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting;
        })).Message);
        Assert.Equal("the participant ada stopped as it connected", (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return connecting;
        })).Message);

        var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting;
        });

        Assert.Equal(TransportReconnection.Cancelled, cancelled.Message);
        Assert.Equal("the participant ada stopped", Assert.IsType<IOException>(cancelled.InnerException).Message);

        // * the next link stands: linked, and a connect goes through it
        await participant.Scheduler.WhenIdle();
        Assert.True(participant.IsLinked);
        await waiting.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled }).WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(ReadyState.Open, waiting.ReadyState);
        Assert.Equal(["the link of ada went down"], WordsOf(reported));
        await participant.DisposeAsync();
        await server.DisposeAsync();
        await serving.DisposeAsync();
    }

    // ── A stop that lets each name go first (spec 15.18, 15.21) ───────────────────────────────────

    [Fact]
    public async Task A_participant_s_stop_lets_each_name_go_and_closes_each_connection_with_1001_at_its_call_then_stops_its_adapter_once_its_broker_let_each_go_each_served_again_at_its_next_link_spec_15_21()
    {
        await using var pair = await LettingPair.Of((inner) =>
        {
            return new CallingAdapter(inner) { HoldsUnsubscribes = true };
        });
        var calling = pair.Calling;
        var before = calling.Calls.Count;
        var stopping = pair.Participant.Stop();

        // * in its turn, its name's unsubscription, then its CLOSE: its link down, its connection
        // forgotten, nothing handed on after its call, its adapter up
        await BrokerPair.Until(
            () =>
            {
                return calling.Unsubscribing == 1;
            },
            "its name let go of");
        await BrokerPair.Until(
            () =>
            {
                return pair.Closes.Count == 1;
            },
            "its client told its close");
        Assert.Equal(["unsubscribe bead/s/interop", "publish bead/i/client"], CallsSince((calling, before)));
        Assert.Equal([(false, false)], pair.Closes);
        Assert.False(pair.Participant.IsLinked);
        Assert.Equal(0, pair.Server.Gauges().Counts["connections"]);
        Assert.Empty(pair.Messages);
        await pair.Scheduler.WhenIdle();
        Assert.False(stopping.IsCompleted, "awaiting its broker's word");

        // * its adapter stopped once its broker let its name go
        Assert.True(calling.SettleUnsubscribe());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(["unsubscribe bead/s/interop", "publish bead/i/client", "stop"], CallsSince((calling, before)));
        Assert.Empty(pair.Participant.Names);

        // * served again at its next link
        await pair.Participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Until(
            () =>
            {
                return pair.Server.Gauges().Counts["names"] == 1;
            },
            "served again");

        var disposing = pair.Participant.DisposeAsync().AsTask();

        await BrokerPair.Until(
            () =>
            {
                return calling.Unsubscribing == 1;
            },
            "let go of again");
        Assert.True(calling.SettleUnsubscribe());
        await disposing.WaitAsync(BrokerPair.Patience, Cancelled);
    }

    [Fact]
    public async Task Refuses_503_an_OPEN_that_comes_while_its_stop_lets_its_names_go_its_adapter_up_spec_15_18_15_21()
    {
        await using var pair = await LettingPair.Of((inner) =>
        {
            return new CallingAdapter(inner) { HoldsUnsubscribes = true };
        });
        var late = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "late" });
        var heard = new ConcurrentQueue<BrokerParcel>();

        late.Message += (message) =>
        {
            if (BrokerParcels.Read(message.Payload).Parcel is { } parcel)
            {
                heard.Enqueue(parcel);
            }

            message.Settle();
        };
        await late.Start();
        await late.Subscribe(["bead", "i", "late"]);

        var stopping = pair.Participant.Stop();

        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Unsubscribing == 1;
            },
            "its name let go of");

        // * its broker holds its name still: the OPEN reaches it, and is refused 503, its adapter up
        const ulong opener = 0xA4_00_00_00_00_00_00_04;

        Assert.Equal(BrokerPublished.Taken, await late.Publish(new BrokerPublication
        {
            Topic = ["bead", "s", "interop"],
            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = opener, Sequence = 1, Id = "late", Incarnation = 0xC0, Bound = 65_536 }),
        }));
        await BrokerPair.Until(
            () =>
            {
                return !heard.IsEmpty;
            },
            "the OPEN answered");
        Assert.Equal([(BrokerParcelKinds.Refuse, opener, (int?)503)], heard.Select((parcel) =>
        {
            return (parcel.Kind, parcel.Opener, parcel.Status);
        }));
        Assert.Equal([(503, "busy", "late")], pair.Refusals.Select((refusal) =>
        {
            return (refusal.Status, refusal.Reason, refusal.Address);
        }));
        Assert.Single(pair.Opened);
        Assert.True(pair.Calling.SettleUnsubscribe());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        await pair.Participant.DisposeAsync();
        await late.Stop();
    }

    [Fact]
    public async Task Refuses_503_an_OPEN_to_a_name_whose_server_has_not_started_spec_15_18_15_21()
    {
        var broker = new MemoryBroker();
        var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
        await using var participant = new BrokerParticipant(adapter);
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var late = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "late" });
        var heard = new ConcurrentQueue<BrokerParcel>();
        var opened = 0;

        server.Connection += (_) => { Interlocked.Increment(ref opened); };
        late.Message += (message) =>
        {
            if (BrokerParcels.Read(message.Payload).Parcel is { } parcel)
            {
                heard.Enqueue(parcel);
            }

            message.Settle();
        };
        await late.Start();
        await late.Subscribe(["bead", "i", "late"]);
        await participant.Start();

        // * its broker holds the name, as one its last run left there
        await adapter.Subscribe(["bead", "s", "interop"]);

        const ulong opener = 0xA4_00_00_00_00_00_00_04;

        Assert.Equal(BrokerPublished.Taken, await late.Publish(new BrokerPublication
        {
            Topic = ["bead", "s", "interop"],
            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = opener, Sequence = 1, Id = "late", Incarnation = 0xC0, Bound = 65_536 }),
        }));
        await BrokerPair.Until(
            () =>
            {
                return !heard.IsEmpty;
            },
            "the OPEN answered");
        Assert.Equal([(BrokerParcelKinds.Refuse, opener, (int?)503)], heard.Select((parcel) =>
        {
            return (parcel.Kind, parcel.Opener, parcel.Status);
        }));
        Assert.Equal(0, Volatile.Read(ref opened));
        await late.Stop();
    }

    [Fact]
    public async Task Lets_go_at_its_stop_a_name_whose_subscription_is_under_way_spec_15_21()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var calling = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" })) { HoldsNames = true, HoldsStops = true };
        var participant = new BrokerParticipant(calling, new BrokerParticipantOptions { Scheduler = scheduler });
        var names = NamesOf(participant);
        var asking = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "asking" });

        await asking.Start();
        await participant.Start();

        var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var starting = server.Start();

        await BrokerPair.Until(
            () =>
            {
                return calling.Naming == 1;
            },
            "its name asked of its broker");

        // * asked, unanswered: its stop lets it go all the same, its broker's word on it coming after
        var stopping = participant.Stop();

        await BrokerPair.Until(
            () =>
            {
                return calling.Calls.Contains("unsubscribe bead/s/interop");
            },
            "its name let go of");
        Assert.True(calling.GrantName());
        await BrokerPair.Until(
            () =>
            {
                return calling.Stopping == 1;
            },
            "its adapter's stop held");
        Assert.Equal(BrokerPublished.NoSubscriber, await asking.Publish(new BrokerPublication { Topic = ["bead", "s", "interop"], Payload = (byte[])[0] }));
        Assert.Empty(participant.Names);
        Assert.DoesNotContain(names, (name) =>
        {
            return name.IsHeld;
        });
        Assert.True(calling.ReleaseStop());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        await ((Task)starting).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing | ConfigureAwaitOptions.ContinueOnCapturedContext);
        await participant.DisposeAsync();
        await server.DisposeAsync();
        await asking.Stop();
    }

    [Fact]
    public async Task Reports_a_name_its_broker_refuses_to_let_go_at_its_stop_keeps_it_held_and_stops_all_the_same_spec_15_21()
    {
        await using var pair = await LettingPair.Of((inner) =>
        {
            return new CallingAdapter(inner) { HoldsUnsubscribes = true, HoldsStops = true };
        });
        var reported = Hearing(pair.Participant);
        var names = NamesOf(pair.Participant);
        var stopping = pair.Participant.Stop();

        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Unsubscribing == 1;
            },
            "its name let go of");
        Assert.True(pair.Calling.SettleUnsubscribe(new IOException("its broker refused to let bead/s/interop go: 0x80")));

        // * reported, held still, and its adapter stopped all the same
        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Stopping == 1;
            },
            "its adapter's stop held");
        Assert.Equal(["its broker refused to let bead/s/interop go: 0x80"], WordsOf(reported));
        Assert.Equal(["interop"], pair.Participant.Names);
        Assert.Equal(1, pair.Server.Gauges().Counts["names"]);
        Assert.Empty(names);
        Assert.True(pair.Calling.ReleaseStop());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);

        // * its stopped clears it
        Assert.Empty(pair.Participant.Names);
        Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
        await pair.Participant.DisposeAsync();
    }

    [Fact]
    public async Task Tells_nothing_of_a_name_its_link_lost_as_it_stopped_spec_15_21()
    {
        await using var pair = await LettingPair.Of((inner) =>
        {
            return new CallingAdapter(inner) { HoldsUnsubscribes = true, HoldsStops = true };
        });
        var reported = Hearing(pair.Participant);
        var names = NamesOf(pair.Participant);
        var stopping = pair.Participant.Stop();

        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Unsubscribing == 1;
            },
            "its name let go of");

        // * its link lost as it lets its name go: what fails then is that loss, reported by none
        pair.Inner.Lose();
        await BrokerPair.Until(
            () =>
            {
                return !pair.Inner.IsLinked;
            },
            "its link lost");
        await pair.Scheduler.WhenIdle();
        Assert.True(pair.Calling.SettleUnsubscribe(new IOException("the link of server is not up")));
        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Stopping == 1;
            },
            "its adapter's stop held");
        Assert.Empty(reported);
        Assert.Empty(names);
        Assert.True(pair.Calling.ReleaseStop());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Empty(pair.Participant.Names);
        Assert.Empty(reported);

        // * its link lost as it lets its name go, its broker letting it go after: told nothing all
        // the same, and held until its stop settles
        await pair.Participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Until(
            () =>
            {
                return pair.Participant.Names.Count == 1;
            },
            "its name held at its next link");
        names.Clear();

        var restopping = pair.Participant.Stop();

        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Unsubscribing == 1;
            },
            "its name let go of again");
        pair.Inner.Lose();
        await BrokerPair.Until(
            () =>
            {
                return !pair.Inner.IsLinked;
            },
            "its link lost again");
        await pair.Scheduler.WhenIdle();
        Assert.True(pair.Calling.SettleUnsubscribe());
        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Stopping == 1;
            },
            "its adapter's stop held again");
        Assert.Empty(names);
        Assert.Single(pair.Participant.Names);
        Assert.True(pair.Calling.ReleaseStop());
        await restopping.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Empty(pair.Participant.Names);
        Assert.Empty(reported);
        await pair.Participant.DisposeAsync();
    }

    private const string NameSubscribed = "subscribe bead/s/interop";
    private const string NameLetGo = "unsubscribe bead/s/interop";
    private const string LetGoRefused = "its broker refused to let bead/s/interop go: 0x80";

    private static int CallsOf(CallingAdapter calling, string call)
    {
        return calling.Calls.Count((each) =>
        {
            return each == call;
        });
    }

    // what its trace tells as it comes: each name held or let go, each report, each CLOSE it hands
    // on, and each state of its link (debugging 13.5)
    private static ConcurrentQueue<string> StepsOf(BrokerParticipant participant)
    {
        var steps = new ConcurrentQueue<string>();

        participant.Debug += (debugEvent) =>
        {
            if (debugEvent.Event == "names")
            {
                steps.Enqueue(debugEvent.IsHeld == true ? "held" : "let-go");
            }
            else if (debugEvent.Event is "link" or "report")
            {
                steps.Enqueue(debugEvent.State ?? debugEvent.Event);
            }
            else if (debugEvent is { Direction: "tx", Kind: "CLOSE" })
            {
                steps.Enqueue("close");
            }
        };

        return steps;
    }

    // what its server's transport reports, each its words
    private static ConcurrentQueue<string> ServerHearing(BrokerTransportServer server)
    {
        var reported = new ConcurrentQueue<string>();

        server.Error += (reason, _) =>
        {
            reported.Enqueue(reason.Message);
        };

        return reported;
    }

    // a held let-go of its name settled, its participant's turns on it run
    private static async Task LetGoSettled((LettingPair Pair, Exception? Failure) settled)
    {
        Assert.True(settled.Pair.Calling.SettleUnsubscribe(settled.Failure));
        await BrokerPair.Delivered(settled.Pair.Calling.LetGoAnswered, settled.Pair.Scheduler);
    }

    // its participant disposed once nothing it asks is held any longer
    private static async Task Released(LettingPair pair)
    {
        pair.Calling.Unhold();
        await pair.Participant.DisposeAsync();
    }

    // a group of its name alone, of `maximumConnections` where given
    private static BrokerTransportServerOptions InGroup(int maximumConnections = 10_000)
    {
        return new BrokerTransportServerOptions { Names = ["interop"], IsInGroup = true, MaximumConnections = maximumConnections };
    }

    [Fact]
    public async Task Reports_no_name_its_broker_refuses_to_let_go_as_its_server_s_transport_stops_once_its_link_was_lost_spec_15_21()
    {
        Exception[] failures =
        [
            new IOException(LetGoRefused),
            new TimeoutException("the subscription of server to bead/s/interop had no UNSUBACK within 300 ms, its connectTimeout"),
        ];

        foreach (var isLost in new[] { true, false })
        {
            foreach (var failure in failures)
            {
                await using var pair = await LettingPair.Of((inner) =>
                {
                    return new CallingAdapter(inner) { HoldsUnsubscribes = true };
                });
                var reported = Hearing(pair.Participant);
                var serverReported = ServerHearing(pair.Server);
                var steps = StepsOf(pair.Participant);
                var stopping = pair.Server.Stop();

                await BrokerPair.Until(
                    () =>
                    {
                        return pair.Calling.Unsubscribing == 1;
                    },
                    "its name let go of");

                // * its link lost and linked again before its broker refused, or past its bound
                if (isLost)
                {
                    pair.Inner.Lose();
                    await BrokerPair.Until(
                        () =>
                        {
                            return steps.Contains("up");
                        },
                        "its link up again");
                }

                await LetGoSettled((pair, failure));
                await stopping.WaitAsync(BrokerPair.Patience, Cancelled);

                if (isLost)
                {
                    Assert.Empty(reported);
                    Assert.Empty(serverReported);
                    Assert.Equal(["close", "down", "up"], steps);
                    Assert.True(pair.Participant.IsLinked);
                }
                else
                {
                    Assert.Equal([failure.Message], WordsOf(reported));
                    Assert.Equal([failure.Message], serverReported);
                    Assert.Equal(["close", "report"], steps);
                }

                await Released(pair);
            }
        }
    }

    [Fact]
    public async Task Reports_once_a_name_its_broker_refuses_to_let_go_as_its_server_s_transport_stops_keeps_it_held_as_its_connections_end_and_lets_it_go_at_its_participant_s_stop_spec_15_21()
    {
        foreach (var (isConnected, isInGroup) in new[] { (false, false), (true, false), (true, true) })
        {
            await using var pair = await LettingPair.Of(
                (inner) =>
                {
                    return new CallingAdapter(inner) { HoldsUnsubscribes = true };
                },
                isInGroup ? InGroup() : null);
            var reported = Hearing(pair.Participant);
            var steps = StepsOf(pair.Participant);
            var ended = new ConcurrentQueue<string>();

            pair.Server.Close += (_, connectionHandle) =>
            {
                ended.Enqueue(connectionHandle);
            };

            if (!isConnected)
            {
                await pair.Client.CloseConnection();
                await BrokerPair.Until(
                    () =>
                    {
                        return ended.Count == 1;
                    },
                    "its connection ended");
            }

            var stopping = pair.Server.Stop();

            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Unsubscribing == 1;
                },
                "its name let go of");
            await LetGoSettled((pair, new IOException(LetGoRefused)));
            await stopping.WaitAsync(BrokerPair.Patience, Cancelled);

            // * reported once, held still, and held as its connection ends
            await BrokerPair.Until(
                () =>
                {
                    return ended.Count == 1;
                },
                "its connection ended");
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal([LetGoRefused], WordsOf(reported));
            Assert.Equal(["interop"], pair.Participant.Names);
            Assert.Equal(1, pair.Server.Gauges().Counts["names"]);

            // * in a group: an OPEN its broker hands the name is dropped, and asks the let-go again
            if (isInGroup)
            {
                await using var late = pair.Clients.Client();
                var missing = Assert.ThrowsAsync<TimeoutException>(() =>
                {
                    return late.Connect(new BrokerTransportClientConnectOptions
                    {
                        Server = "interop",
                        Timeout = TimeSpan.FromMilliseconds(2500),
                        CancellationToken = Cancelled,
                    });
                });

                await BrokerPair.Until(
                    () =>
                    {
                        return pair.Calling.Unsubscribing == 1;
                    },
                    "its name let go of again");
                await LetGoSettled((pair, new IOException(LetGoRefused)));
                await missing;
                Assert.Empty(pair.Refusals);
            }

            Assert.Equal(isInGroup ? 2 : 1, CallsOf(pair.Calling, NameLetGo));
            Assert.Equal([LetGoRefused], WordsOf(reported));
            Assert.Equal(["interop"], pair.Participant.Names);
            Assert.Equal(1, pair.Server.Gauges().Counts["names"]);
            Assert.DoesNotContain("held", steps);
            Assert.DoesNotContain("let-go", steps);

            // * its participant's stop asks once more, granted: told let go once, then its stopped
            // clears it
            pair.Calling.HoldsUnsubscribes = false;

            var mark = steps.Count;

            await pair.Participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(isInGroup ? 3 : 2, CallsOf(pair.Calling, NameLetGo));
            Assert.Equal(["let-go", "stopped"], steps.Skip(mark));
            Assert.Empty(pair.Participant.Names);
            Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
            await Released(pair);
        }
    }

    [Fact]
    public async Task Serves_at_its_next_start_a_name_its_stop_could_not_let_go_asking_its_broker_for_it_again_and_lets_it_go_at_the_stop_after_spec_15_21()
    {
        foreach (var isGranted in new[] { true, false })
        {
            await using var pair = await LettingPair.Of((inner) =>
            {
                return new CallingAdapter(inner) { HoldsUnsubscribes = true };
            });
            var reported = Hearing(pair.Participant);
            var steps = StepsOf(pair.Participant);
            var stopping = pair.Server.Stop();

            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Unsubscribing == 1;
                },
                "its name let go of");
            await LetGoSettled((pair, new IOException(LetGoRefused)));
            await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal([LetGoRefused], WordsOf(reported));
            Assert.Equal(["interop"], pair.Participant.Names);

            // * its next start asks its broker for it again
            var asked = CallsOf(pair.Calling, NameSubscribed);
            var mark = steps.Count;

            pair.Calling.HoldsNames = true;

            var starting = pair.Server.Start();

            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Naming == 1;
                },
                "its name asked of its broker again");

            if (!isGranted)
            {
                // * refused: its start fails, as a refused subscription fails it, and the name is held still
                Assert.True(pair.Calling.RefuseName(new IOException("its broker refused bead/s/interop: 0x80")));
                await Assert.ThrowsAsync<IOException>(() =>
                {
                    return starting.WaitAsync(BrokerPair.Patience, Cancelled);
                });
                Assert.Equal(asked + 1, CallsOf(pair.Calling, NameSubscribed));
                Assert.Equal(["interop"], pair.Participant.Names);
                Assert.Empty(steps.Skip(mark));

                // * the failed start asks that let-go again, and the name goes
                Assert.Equal(1, pair.Calling.Unsubscribing);
                await LetGoSettled((pair, null));
                Assert.Equal(["let-go"], steps.Skip(mark));
                Assert.Empty(pair.Participant.Names);
                await Released(pair);

                continue;
            }

            // * granted: nothing told, its name held already, and served
            Assert.True(pair.Calling.GrantName());
            await starting.WaitAsync(BrokerPair.Patience, Cancelled);
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(asked + 1, CallsOf(pair.Calling, NameSubscribed));
            Assert.Empty(steps.Skip(mark));
            Assert.Equal(1, pair.Server.Gauges().Counts["names"]);

            await using var again = pair.Clients.Client();

            await again.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
            await BrokerPair.Until(
                () =>
                {
                    return pair.Opened.Count == 2;
                },
                "an OPEN to it accepted");

            // * the stop after lets it go, told once after its CLOSEs
            var restopping = pair.Server.Stop();

            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Unsubscribing == 1;
                },
                "its name let go of again");
            await LetGoSettled((pair, null));
            await restopping.WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(["close", "let-go"], steps.Skip(mark));
            Assert.Equal([LetGoRefused], WordsOf(reported));
            Assert.Empty(pair.Participant.Names);
            Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
            await Released(pair);
        }
    }

    [Fact]
    public async Task Asks_no_name_of_a_server_whose_start_failed_as_its_participant_links_anew_and_serves_them_all_at_its_next_start_spec_15_21()
    {
        foreach (var isLinkedBefore in new[] { true, false })
        {
            var calling = new CallingAdapter(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "server" })) { HoldsNames = true };
            await using var participant = new BrokerParticipant(calling);
            var server = participant.Server(new BrokerTransportServerOptions { Names = ["orders", "admin"] });

            if (isLinkedBefore)
            {
                await participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
            }

            await RefusedAtItsSecondName((calling, server));

            // * its next link asks none of that server's names
            var asked = NamesAsked(calling).Length;

            calling.HoldsNames = false;
            await participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
            await participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
            await Task.Delay(Silence, Cancelled);
            Assert.Equal((asked, 0), (NamesAsked(calling).Length, participant.Names.Count));

            // * its next start asks them all, and holds them
            await server.Start().WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(["subscribe bead/s/admin", "subscribe bead/s/orders"], NamesAsked(calling).Skip(asked).Order(StringComparer.Ordinal));
            Assert.Equal(["admin", "orders"], participant.Names.Order(StringComparer.Ordinal));
            Assert.Equal(2, server.Gauges().Counts["names"]);
        }
    }

    // what shows that nothing happens: past the 2 seconds of spec 15.12 and every platform's check
    private static readonly TimeSpan Silence = TimeSpan.FromSeconds(3);

    // a server's start, its first name granted and held, its second refused, which fails it
    private static async Task RefusedAtItsSecondName((CallingAdapter Calling, BrokerTransportServer Server) refused)
    {
        const string Why = "its broker refused bead/s/admin: 0x87";
        var (calling, server) = refused;
        var starting = server.Start();

        await BrokerPair.Until(
            () =>
            {
                return calling.Naming == 2;
            },
            "each name asked");
        Assert.True(calling.GrantName());
        await BrokerPair.Until(
            () =>
            {
                return server.Gauges().Counts["names"] == 1;
            },
            "the first name held");
        Assert.True(calling.RefuseName(new IOException(Why)));
        Assert.Equal(Why, (await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
    }

    [Fact]
    public async Task Waits_at_its_start_for_a_name_s_subscription_its_stop_met_then_asks_that_name_again_spec_15_21()
    {
        foreach (var isGranted in new[] { true, false })
        {
            // * a group of one connection, its name let go at that bound, then its connection ended:
            // its rejoin's subscription asked, its answer held
            await using var pair = await LettingPair.Of(
                (inner) =>
                {
                    return new CallingAdapter(inner);
                },
                InGroup(1));

            await BrokerPair.Until(
                () =>
                {
                    return pair.Participant.Names.Count == 0;
                },
                "its name let go at its bound");

            var reported = Hearing(pair.Participant);
            var names = NamesOf(pair.Participant);
            var asked = CallsOf(pair.Calling, NameSubscribed);

            pair.Calling.HoldsNames = true;
            pair.Calling.HoldsUnsubscribes = true;
            await pair.Client.CloseConnection();
            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Naming == 1;
                },
                "its rejoin asked of its broker");

            // * its stop meets it: its let-go refused first, and its stop settled
            var stopping = pair.Server.Stop();

            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Unsubscribing == 1;
                },
                "its name let go of");
            await LetGoSettled((pair, new IOException(LetGoRefused)));
            await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal([LetGoRefused], WordsOf(reported));

            // * its start asks nothing before that SUBACK is answered
            var starting = pair.Server.Start();

            await BrokerPair.Delivered(Task.CompletedTask, pair.Scheduler);
            Assert.Equal(asked + 1, CallsOf(pair.Calling, NameSubscribed));
            Assert.False(starting.IsCompleted);

            if (isGranted)
            {
                // * granted: held as a let-go it could not make leaves it, told once
                Assert.True(pair.Calling.GrantName());
                await BrokerPair.Delivered(pair.Calling.NameAnswered, pair.Scheduler);
                Assert.Equal([("interop", true)], names);
            }
            else
            {
                Assert.True(pair.Calling.RefuseName(new IOException("its broker refused bead/s/interop: 0x80")));
                await BrokerPair.Delivered(pair.Calling.NameAnswered, pair.Scheduler);
                Assert.Empty(names);
            }

            // * then its start asks it again, held once its broker grants it
            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Naming == 1;
                },
                "its name asked of its broker again");
            Assert.True(pair.Calling.GrantName());
            await starting.WaitAsync(BrokerPair.Patience, Cancelled);
            await BrokerPair.Delivered(pair.Calling.NameAnswered, pair.Scheduler);
            Assert.Equal(asked + 2, CallsOf(pair.Calling, NameSubscribed));
            Assert.Equal([("interop", true)], names);
            Assert.Equal(["interop"], pair.Participant.Names);
            Assert.Equal(1, pair.Server.Gauges().Counts["names"]);
            Assert.Equal([LetGoRefused], WordsOf(reported));
            await Released(pair);
        }
    }

    [Fact]
    public async Task Reports_once_a_name_its_broker_refuses_to_let_go_as_its_server_s_transport_stops_while_its_participant_links_anew_spec_15_21()
    {
        foreach (var isGranted in new[] { true, false })
        {
            await using var pair = await LettingPair.Of((inner) =>
            {
                return new CallingAdapter(inner);
            });
            var reported = Hearing(pair.Participant);
            var steps = StepsOf(pair.Participant);

            // * its link lost: its relink's subscription of its name asked, its answer held
            pair.Calling.HoldsNames = true;
            pair.Calling.HoldsUnsubscribes = true;
            pair.Inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Naming == 1;
                },
                "its relink's subscription asked");

            // * its server's stop: its let-go meets that subscription, asked on the new link, and is
            // refused before its SUBACK
            var stopping = pair.Server.Stop();

            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Unsubscribing == 1;
                },
                "its name let go of");
            await LetGoSettled((pair, new IOException(LetGoRefused)));
            await stopping.WaitAsync(BrokerPair.Patience, Cancelled);

            if (isGranted)
            {
                Assert.True(pair.Calling.GrantName());
            }
            else
            {
                Assert.True(pair.Calling.RefuseName(new IOException("its broker refused bead/s/interop: 0x80")));
            }

            await BrokerPair.Delivered(pair.Calling.NameAnswered, pair.Scheduler);
            await BrokerPair.Until(
                () =>
                {
                    return steps.Contains("up");
                },
                "its link up again");
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal([LetGoRefused], WordsOf(reported));
            Assert.True(pair.Participant.IsLinked);

            if (isGranted)
            {
                // * held once its SUBACK came, told after the report
                Assert.Equal(["down", "report", "held", "up"], steps);
                Assert.Equal(["interop"], pair.Participant.Names);
                Assert.Equal(1, pair.Server.Gauges().Counts["names"]);
            }
            else
            {
                Assert.Equal(["down", "report", "up"], steps);
                Assert.Empty(pair.Participant.Names);
                Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
            }

            await Released(pair);
        }
    }

    [Fact]
    public async Task Asks_again_the_let_go_of_a_name_its_stopped_server_s_transport_drops_an_OPEN_to_and_tells_it_once_let_go_spec_15_21()
    {
        foreach (var isGranted in new[] { true, false })
        {
            // * a group of one member, its name held, its stop's let-go refused
            await using var pair = await LettingPair.Of(
                (inner) =>
                {
                    return new CallingAdapter(inner) { HoldsUnsubscribes = true };
                },
                InGroup());
            var reported = Hearing(pair.Participant);
            var names = NamesOf(pair.Participant);
            var stopping = pair.Server.Stop();

            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Unsubscribing == 1;
                },
                "its name let go of");
            await LetGoSettled((pair, new IOException(LetGoRefused)));
            await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal([LetGoRefused], WordsOf(reported));

            // * the first OPEN asks the let-go again and the second joins the silence
            await using var first = pair.Clients.Client();
            await using var second = pair.Clients.Client();
            var options = new BrokerTransportClientConnectOptions
            {
                Server = "interop",
                Timeout = TimeSpan.FromMilliseconds(2500),
                CancellationToken = Cancelled,
            };
            var firstSilent = Assert.ThrowsAsync<TimeoutException>(() =>
            {
                return first.Connect(options);
            });
            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Unsubscribing == 1;
                },
                "its name let go of again");
            var secondSilent = Assert.ThrowsAsync<TimeoutException>(() =>
            {
                return second.Connect(options);
            });
            await Task.WhenAll(firstSilent, secondSilent);
            Assert.Equal(2, CallsOf(pair.Calling, NameLetGo));
            Assert.Empty(pair.Refusals);

            if (isGranted)
            {
                await LetGoSettled((pair, null));
                Assert.Equal([("interop", false)], names);
                Assert.Empty(pair.Participant.Names);
                Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
            }
            else
            {
                await LetGoSettled((pair, new IOException(LetGoRefused)));
                Assert.Empty(names);
                Assert.Equal(["interop"], pair.Participant.Names);
                Assert.Equal(1, pair.Server.Gauges().Counts["names"]);
            }

            Assert.Equal(2, CallsOf(pair.Calling, NameLetGo));
            Assert.Equal([LetGoRefused], WordsOf(reported));
            await Released(pair);
        }
    }

    [Fact]
    public async Task Settles_its_server_s_transport_s_stop_once_its_participant_hears_the_link_that_asked_its_let_go_lost_and_starts_it_again_before_that_answer_comes()
    {
        var pair = await SettlingPair.Of();

        await pair.Server.Start().WaitAsync(BrokerPair.Patience, Cancelled);

        // * its let-go asked, its answer held, then its link lost and linked again
        var mark = pair.Steps.Count;

        pair.Calling.HoldsUnsubscribes = true;

        var stopping = pair.Server.Stop();

        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Unsubscribing == 1;
            },
            "its name let go of");
        pair.Inner.Lose();
        await BrokerPair.Until(
            () =>
            {
                return pair.Steps.Skip(mark).Contains("up");
            },
            "its link up again");

        // * its stop settled, that answer awaited no more, and it starts again on the new link
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        await pair.Server.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(["interop"], pair.Participant.Names);

        // * the lost link's answer, once it comes, lets nothing go and tells nothing
        Assert.True(pair.Calling.SettleUnsubscribe());
        await BrokerPair.Delivered(pair.Calling.LetGoAnswered, pair.Scheduler);
        Assert.Equal(["down", "up", "held"], pair.Steps.Skip(mark));
        Assert.Equal(["interop"], pair.Participant.Names);
        Assert.Empty(pair.Reported);
        Assert.Empty(pair.ServerReported);
        await pair.Released();
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Settles_started_a_server_s_start_made_as_its_participant_connects_anew_and_serves_its_names_at_that_link(bool isGranted)
    {
        var pair = await SettlingPair.Of(holdsStart: 1);
        var mark = pair.Calling.Calls.Count;
        var steps = pair.Steps.Count;

        pair.Calling.HoldsNames = true;
        try
        {
            pair.Inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Holding == 1;
                },
                "its next start held");

            await pair.Server.Start().WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(ReadyState.Open, pair.Server.ReadyState);
            Assert.Equal(["start"], pair.Calling.Calls.Skip(mark));
            Assert.Empty(pair.Participant.Names);

            Assert.True(pair.Calling.Release());
            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Naming == 1;
                },
                "the next link asks the name");
            Assert.Equal(["start", "subscribe bead/i/server", "subscribe bead/s/interop"], pair.Calling.Calls.Skip(mark));
            Assert.DoesNotContain("up", pair.Steps.Skip(steps));

            Assert.True(isGranted ? pair.Calling.GrantName() : pair.Calling.RefuseName(new IOException("the broker refuses")));
            await BrokerPair.Until(
                () =>
                {
                    return pair.Steps.Skip(steps).Contains("up");
                },
                "its link up again");
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(ReadyState.Open, pair.Server.ReadyState);
            Assert.Empty(pair.Reported);

            if (isGranted)
            {
                Assert.Equal(["interop"], pair.Participant.Names);
                Assert.Empty(pair.ServerReported);
                Assert.Equal(["down", "held", "up"], pair.Steps.Skip(steps));

                await using var peer = new BrokerParticipant(pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }));
                await using var client = peer.Client();

                await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop" }).WaitAsync(BrokerPair.Patience, Cancelled);
                Assert.Equal(ReadyState.Open, client.ReadyState);
            }
            else
            {
                Assert.Empty(pair.Participant.Names);
                Assert.Single(pair.ServerReported);
                Assert.Equal(["down", "report", "up"], pair.Steps.Skip(steps));
            }
        }
        finally
        {
            pair.Calling.Release();
            await pair.Released();
        }

        if (isGranted)
        {
            var next = await SettlingPair.Of(holdsStart: 1);
            try
            {
                await next.Server.Start();
                next.Calling.HoldsUnsubscribes = true;
                var disposing = next.Server.DisposeAsync();
                await BrokerPair.Until(() =>
                {
                    return next.Calling.Unsubscribing == 1;
                }, "the let-go held");

                next.Inner.Lose();
                await BrokerPair.Until(() =>
                {
                    return next.Calling.Holding == 1;
                }, "the next link's start held");
                await disposing.AsTask().WaitAsync(BrokerPair.Patience, Cancelled);

                var replacement = next.Participant.Server(new BrokerTransportServerOptions { IsInGroup = true, Names = ["interop"] });

                await replacement.Start().WaitAsync(BrokerPair.Patience, Cancelled);
                Assert.Equal(ReadyState.Open, replacement.ReadyState);
                Assert.Single(next.Calling.NameSubscriptions);
                next.Calling.HoldsUnsubscribes = false;
                Assert.True(next.Calling.Release());
                await BrokerPair.Until(() =>
                {
                    return next.Participant.IsLinked;
                }, "the next link up");

                Assert.Equal([(Name: "interop", Group: (string?)null), (Name: "interop", Group: (string?)"interop")], next.Calling.NameSubscriptions);
                Assert.Equal(["interop"], next.Participant.Names);
            }
            finally
            {
                next.Calling.Release();
                await next.Released();
            }
        }
    }

    [Fact]
    public async Task Settles_started_its_server_s_transport_s_start_once_its_participant_hears_the_link_that_asked_its_subscription_lost_and_stops_it_before_that_answer_comes()
    {
        // * its subscription's answer held as its link is lost, then granted once linked again
        {
            var pair = await SettlingPair.Of();
            var mark = pair.Steps.Count;

            pair.Calling.HoldsNames = true;

            var starting = pair.Server.Start();

            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Naming == 1;
                },
                "its name asked of its broker");
            pair.Calling.HoldsNames = false;
            pair.Inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return pair.Steps.Skip(mark).Contains("up");
                },
                "its link up again");
            await starting.WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(["interop"], pair.Participant.Names);
            await pair.Server.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.True(pair.Calling.GrantName());
            await BrokerPair.Delivered(pair.Calling.NameAnswered, pair.Scheduler);
            Assert.Equal(["down", "held", "up", "let-go"], pair.Steps.Skip(mark));
            Assert.Empty(pair.Participant.Names);
            Assert.Empty(pair.Reported);
            Assert.Empty(pair.ServerReported);
            await pair.Released();
        }

        // * refused right after its link was heard lost, as an adapter fails what that link asked:
        // started all the same
        {
            var pair = await SettlingPair.Of();
            var mark = pair.Steps.Count;

            pair.Calling.HoldsNames = true;

            var starting = pair.Server.Start();

            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Naming == 1;
                },
                "its name asked of its broker");
            pair.Calling.HoldsNames = false;
            pair.Inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return pair.Steps.Skip(mark).Contains("down");
                },
                "its link heard lost");
            Assert.True(pair.Calling.RefuseName(new IOException("the link of server went down")));
            await starting.WaitAsync(BrokerPair.Patience, Cancelled);
            await BrokerPair.Delivered(pair.Calling.NameAnswered, pair.Scheduler);
            await BrokerPair.Until(
                () =>
                {
                    return pair.Steps.Skip(mark).Contains("up");
                },
                "its link up again");
            await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(["interop"], pair.Participant.Names);
            Assert.Empty(pair.Reported);
            Assert.Empty(pair.ServerReported);
            await pair.Released();
        }

        // * its relink's subscription held, and its link lost again before up: linked again, that
        // answer held still, and its stop settles
        {
            var pair = await SettlingPair.Of();

            await pair.Server.Start().WaitAsync(BrokerPair.Patience, Cancelled);

            var mark = pair.Steps.Count;

            pair.Calling.HoldsNames = true;
            pair.Inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Naming == 1;
                },
                "its relink's subscription asked");
            pair.Calling.HoldsNames = false;
            pair.Inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return pair.Steps.Skip(mark).Contains("up");
                },
                "its link up again");
            Assert.Equal(1, pair.Calling.Naming);
            await pair.Server.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.True(pair.Calling.GrantName());
            await BrokerPair.Delivered(pair.Calling.NameAnswers.First(), pair.Scheduler);
            Assert.Equal(["down", "held", "up", "let-go"], pair.Steps.Skip(mark));
            Assert.Empty(pair.Participant.Names);
            Assert.Empty(pair.Reported);
            Assert.Empty(pair.ServerReported);
            await pair.Released();
        }
    }

    [Fact]
    public async Task Settles_its_stop_once_it_hears_its_link_lost_as_it_awaits_its_broker_s_word_on_a_name()
    {
        var pair = await SettlingPair.Of();

        await pair.Server.Start().WaitAsync(BrokerPair.Patience, Cancelled);

        // * its let-go asked, its answer held, and its link lost as its stop awaits it
        var mark = pair.Steps.Count;

        pair.Calling.HoldsUnsubscribes = true;

        var stopping = pair.Participant.Stop();

        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Unsubscribing == 1;
            },
            "its name let go of");
        pair.Inner.Lose();
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(["stopped"], pair.Steps.Skip(mark));

        // * that answer, once it comes, tells nothing
        Assert.True(pair.Calling.SettleUnsubscribe());
        await BrokerPair.Delivered(pair.Calling.LetGoAnswered, pair.Scheduler);
        Assert.Equal(["stopped"], pair.Steps.Skip(mark));
        Assert.Empty(pair.Participant.Names);
        Assert.Empty(pair.Reported);
        Assert.Empty(pair.ServerReported);
        await pair.Released();
    }

    [Fact]
    public async Task Settles_started_a_server_s_start_whose_subscription_its_stop_met_once_that_stop_ended_its_link_though_its_adapter_never_answered()
    {
        var pair = await SettlingPair.Of();
        var mark = pair.Steps.Count;

        // * its subscription's answer held, its let-go answered
        pair.Calling.HoldsNames = true;

        var starting = pair.Server.Start();

        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Naming == 1;
            },
            "its name asked of its broker");
        pair.Calling.HoldsNames = false;
        await pair.Participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);

        // * started once its stop ended its link, before any next start
        await starting.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Empty(pair.Reported);
        Assert.Empty(pair.ServerReported);

        // * that answer, once it comes, holds nothing and tells nothing
        Assert.True(pair.Calling.GrantName());
        await BrokerPair.Delivered(pair.Calling.NameAnswered, pair.Scheduler);
        Assert.Equal(["stopped"], pair.Steps.Skip(mark));
        Assert.Empty(pair.Participant.Names);
        Assert.Empty(pair.Reported);
        Assert.Empty(pair.ServerReported);
        await pair.Released();
    }

    [Fact]
    public async Task Asks_again_at_its_group_s_next_fill_the_let_go_of_a_name_its_broker_refused_to_let_go_at_maximumConnections_spec_15_18()
    {
        // * a group of one connection, filled as it is made: its let-go refused, reported, the name
        // held
        await using var pair = await LettingPair.Of(
            (inner) =>
            {
                return new CallingAdapter(inner) { HoldsUnsubscribes = true };
            },
            InGroup(1));
        var reported = Hearing(pair.Participant);
        var names = NamesOf(pair.Participant);

        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Unsubscribing == 1;
            },
            "its name left at its bound");

        var subscribed = CallsOf(pair.Calling, NameSubscribed);

        await LetGoSettled((pair, new IOException(LetGoRefused)));
        Assert.Equal([LetGoRefused], WordsOf(reported));
        Assert.Equal(["interop"], pair.Participant.Names);

        // * full: a second client's OPEN refused 503 asks that let-go again, refused, reported no more
        await using var second = pair.Clients.Client();

        Assert.NotNull(await Record.ExceptionAsync(() =>
        {
            return second.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        }));
        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Unsubscribing == 1;
            },
            "its name let go of again");
        await LetGoSettled((pair, new IOException(LetGoRefused)));
        Assert.Equal([LetGoRefused], WordsOf(reported));

        // * its first client gone: its subscription asked again, its grant telling nothing
        await pair.Client.CloseConnection();
        await BrokerPair.Until(
            () =>
            {
                return CallsOf(pair.Calling, NameSubscribed) == subscribed + 1;
            },
            "its name asked of its broker again");
        await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Empty(names);

        // * a third client fills it again: its let-go asked, granted, and told once
        await using var third = pair.Clients.Client();

        await third.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Unsubscribing == 1;
            },
            "its name left at its bound again");
        await LetGoSettled((pair, null));
        Assert.Equal(3, CallsOf(pair.Calling, NameLetGo));
        Assert.Equal(subscribed + 1, CallsOf(pair.Calling, NameSubscribed));
        Assert.Equal([LetGoRefused], WordsOf(reported));
        Assert.Equal([("interop", false)], names);
        Assert.Empty(pair.Participant.Names);
        Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
        await Released(pair);
    }

    // what it asked of its adapter since `before` but its peers' departures, which each connection's
    // end lets go
    private static string[] CallsSince((CallingAdapter Calling, int Before) since)
    {
        return [.. since.Calling.Calls.Skip(since.Before).Where((call) =>
        {
            return !call.Contains("bead/d/", StringComparison.Ordinal);
        })];
    }

    // the `names` events its trace tells, each its name and whether held (debugging 13.5)
    private static ConcurrentQueue<(string Name, bool IsHeld)> NamesOf(BrokerParticipant participant)
    {
        var names = new ConcurrentQueue<(string Name, bool IsHeld)>();

        participant.Debug += (debugEvent) =>
        {
            if (debugEvent is { Event: "names", Name: { } name, IsHeld: { } isHeld })
            {
                names.Enqueue((name, isHeld));
            }
        };

        return names;
    }

    // a participant `server` over an adapter of the test's, on one scheduler with its broker,
    // linked again at once once lost, serving interop alone unless told, started; a client of
    // `client`'s connected to it; and what each told. Its dispose disposes the client's side: the
    // server's participant is the test's to dispose
    private sealed class LettingPair : IAsyncDisposable
    {
        private LettingPair(Func<MemoryBrokerAdapter, CallingAdapter> calling, BrokerTransportServerOptions? serving)
        {
            Broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = Scheduler });
            Inner = Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
            Calling = calling(Inner);
            Participant = new BrokerParticipant(Calling, new BrokerParticipantOptions { Scheduler = Scheduler, Reconnect = new TransportClientReconnectOptions { Delay = Immediately } });
            Server = Participant.Server(serving ?? new BrokerTransportServerOptions { Names = ["interop"] });
            Clients = new BrokerParticipant(Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }), new BrokerParticipantOptions { Scheduler = Scheduler });
            Client = Clients.Client();
            Server.Connection += Opened.Enqueue;
            Server.Message += (message, connectionHandle) =>
            {
                Messages.Enqueue(connectionHandle);
            };
            Server.Refusal += Refusals.Enqueue;
            Client.Close += (isClean, isQuick) =>
            {
                Closes.Enqueue((isClean, isQuick));
            };
        }

        public SerialScheduler Scheduler { get; } = new();

        public MemoryBroker Broker { get; }

        public MemoryBrokerAdapter Inner { get; }

        public CallingAdapter Calling { get; }

        public BrokerParticipant Participant { get; }

        public BrokerTransportServer Server { get; }

        public BrokerParticipant Clients { get; }

        public BrokerTransportClient Client { get; }

        public ConcurrentQueue<string> Opened { get; } = new();

        public ConcurrentQueue<string> Messages { get; } = new();

        public ConcurrentQueue<TransportServerRefusal> Refusals { get; } = new();

        public ConcurrentQueue<(bool IsClean, bool IsQuick)> Closes { get; } = new();

        public static async Task<LettingPair> Of(Func<MemoryBrokerAdapter, CallingAdapter> calling, BrokerTransportServerOptions? serving = null)
        {
            var pair = new LettingPair(calling, serving);

            await pair.Server.Start();
            await pair.Client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
            await BrokerPair.Until(
                () =>
                {
                    return pair.Opened.Count == 1;
                },
                "told open");

            return pair;
        }

        public async ValueTask DisposeAsync()
        {
            await Client.DisposeAsync();
            await Clients.DisposeAsync();
        }
    }

    // a participant over an adapter of the test's, on one scheduler with its broker, linked again at
    // once once lost, started, and its server's transport serving interop, unstarted; what each
    // reports, and what its trace tells from then on
    private sealed class SettlingPair
    {
        private SettlingPair(int? holdsStart)
        {
            Broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = Scheduler });
            Inner = Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
            Calling = new CallingAdapter(Inner) { HoldsStart = holdsStart };
            Participant = new BrokerParticipant(Calling, new BrokerParticipantOptions { Scheduler = Scheduler, Reconnect = new TransportClientReconnectOptions { Delay = Immediately } });
            Server = Participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
            Reported = Hearing(Participant);
            ServerReported = ServerHearing(Server);
            Steps = StepsOf(Participant);
        }

        public SerialScheduler Scheduler { get; } = new();

        public MemoryBroker Broker { get; }

        public MemoryBrokerAdapter Inner { get; }

        public CallingAdapter Calling { get; }

        public BrokerParticipant Participant { get; }

        public BrokerTransportServer Server { get; }

        public ConcurrentQueue<Exception> Reported { get; }

        public ConcurrentQueue<string> ServerReported { get; }

        public ConcurrentQueue<string> Steps { get; }

        public static async Task<SettlingPair> Of(int? holdsStart = null)
        {
            var pair = new SettlingPair(holdsStart);

            await pair.Participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);

            return pair;
        }

        // its participant disposed once nothing it asks is held any longer
        public async Task Released()
        {
            Calling.Unhold();
            await Participant.DisposeAsync();
        }
    }

    private static readonly TransportClientReconnectDelay Immediately = new TransportClientReconnectDelay(TimeSpan.Zero);

    // what a participant reports, each kept whole, its inner exception among it
    private static ConcurrentQueue<Exception> Hearing(BrokerParticipant participant)
    {
        var reported = new ConcurrentQueue<Exception>();

        participant.Error += reported.Enqueue;

        return reported;
    }

    // the states its link told its trace, as they come
    private static ConcurrentQueue<string> LinksOf(BrokerParticipant participant)
    {
        var links = new ConcurrentQueue<string>();

        participant.Debug += (debugEvent) =>
        {
            if (debugEvent.Event == "link")
            {
                links.Enqueue(debugEvent.State!);
            }
        };

        return links;
    }

    private static int StartsOf(CallingAdapter calling)
    {
        return calling.Calls.Count((call) =>
        {
            return call == "start";
        });
    }

    // the names a log tells handed from `from` on, in their order
    private static string[] HandedSince((ConcurrentQueue<string> Log, int From) since)
    {
        return [.. since.Log.Skip(since.From).Where((line) =>
        {
            return line.StartsWith("handed ", StringComparison.Ordinal);
        })];
    }

    private static string[] WordsOf(ConcurrentQueue<Exception> reported)
    {
        return [.. reported.Select((reason) =>
        {
            return reason.Message;
        })];
    }

    // the words of each exception a walk from a report reaches, its inner ones in order
    private static string[] CausesOf(Exception report)
    {
        var causes = new List<string>();

        for (var cause = report.InnerException; cause is not null; cause = cause.InnerException)
        {
            causes.Add(cause.Message);
        }

        return [.. causes];
    }

    // the starts of its link an adapter wrote down, its first among them
    private static int StartsIn(CallingAdapter recording)
    {
        return recording.Calls.Count((call) =>
        {
            return call == "start";
        });
    }

    // the acceptor's half, a test's own peer's
    private const ulong AcceptorHalf = 0xA1_00_00_00_00_00_00_01;

    // a peer of the test's own, serving interop, that accepts the client's connect, its bound given;
    // what it hears from then on, and the client's half
    private static async Task<(MemoryBrokerAdapter Acceptor, ConcurrentQueue<BrokerParcel> Heard, ulong Opener)> AcceptedOf((MemoryBroker Broker, BrokerTransportClient Client) connect, long bound)
    {
        var acceptor = connect.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "acceptor" });
        var heard = new ConcurrentQueue<BrokerParcel>();

        acceptor.Message += (message) =>
        {
            if (BrokerParcels.Read(message.Payload).Parcel is { } parcel)
            {
                heard.Enqueue(parcel);
            }

            message.Settle();
        };
        await acceptor.Start();
        await acceptor.Subscribe(["bead", "i", "acceptor"]);
        await acceptor.Subscribe(["bead", "s", "interop"]);

        var connecting = connect.Client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        await BrokerPair.Until(
            () =>
            {
                return heard.Count == 1;
            },
            "its OPEN reaches the name");
        Assert.True(heard.TryDequeue(out var open));
        await acceptor.Publish(new BrokerPublication
        {
            Topic = ["bead", "i", "ada"],
            Payload = BrokerParcels.Write(new BrokerParcel
            {
                Kind = BrokerParcelKinds.Accept,
                Flags = BrokerParcelFlags.Secure,
                Opener = open.Opener,
                Acceptor = AcceptorHalf,
                Sequence = 1,
                Id = "acceptor",
                Incarnation = 0xC0,
                Bound = bound,
            }),
        });
        await connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Until(
            () =>
            {
                return heard.Count == 1;
            },
            "its third leg's PING, the second of its sequence");
        Assert.Equal((BrokerParcelKinds.Ping, 2UL), (heard.Single().Kind, heard.Single().Sequence));
        heard.Clear();

        return (acceptor, heard, open.Opener);
    }

    // an envelope of `length` bytes, each `value`, in one DATA
    private static BrokerParcel DataOf(byte value, int length = 1)
    {
        return new BrokerParcel { Kind = BrokerParcelKinds.Data, Carried = Enumerable.Repeat(value, length).ToArray() };
    }

    // a participant `ada` of the options given whose `Count` client transports each hold a
    // connection to a peer of the test's own, `acceptor`, on one scheduler with their broker: what
    // each heard, how each closed, and the parcels the peer sends on each, numbered from 2
    private static async Task<(List<HeldConnection> Connections, HeldPeer Peer)> HeldConnectionsOf((BrokerParticipantOptions Options, int Count) held, BrokerTransportClientOptions? clientOptions = null)
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var acceptor = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "acceptor" });
        var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), held.Options with { Scheduler = scheduler });
        var peer = new HeldPeer(scheduler, participant);
        var connections = new List<HeldConnection>();

        acceptor.Message += (message) =>
        {
            if (BrokerParcels.Read(message.Payload).Parcel is { } parcel)
            {
                peer.Heard.Enqueue(parcel);
            }

            message.Settle();
        };
        await acceptor.Start();
        await acceptor.Subscribe(["bead", "i", "acceptor"]);
        await acceptor.Subscribe(["bead", "s", "interop"]);

        for (var index = 0; index < held.Count; index += 1)
        {
            var client = participant.Client(clientOptions);
            var acceptorHalf = AcceptorHalf + (ulong)index;

            peer.Heard.Clear();

            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

            await BrokerPair.Until(
                () =>
                {
                    return !peer.Heard.IsEmpty;
                },
                "its OPEN reaches the name");
            Assert.True(peer.Heard.TryDequeue(out var open));
            await acceptor.Publish(new BrokerPublication
            {
                Topic = ["bead", "i", "ada"],
                Payload = BrokerParcels.Write(new BrokerParcel
                {
                    Kind = BrokerParcelKinds.Accept,
                    Flags = BrokerParcelFlags.Secure,
                    Opener = open.Opener,
                    Acceptor = acceptorHalf,
                    Sequence = 1,
                    Id = "acceptor",
                    Incarnation = 0xC0,
                    Bound = 65_536,
                }),
            });
            await connecting.WaitAsync(BrokerPair.Patience, Cancelled);
            await BrokerPair.Until(
                () =>
                {
                    return !peer.Heard.IsEmpty;
                },
                "its third leg's PING");
            peer.Heard.Clear();
            connections.Add(new HeldConnection(client, (acceptor, (open.Opener, acceptorHalf))));
        }

        return (connections, peer);
    }

    // the peer of the test's own, the participant its connections go through, and what the peer
    // heard; settled once their scheduler is idle
    private sealed class HeldPeer(SerialScheduler scheduler, BrokerParticipant participant) : IAsyncDisposable
    {
        public ConcurrentQueue<BrokerParcel> Heard { get; } = new();

        // what was published taken, and what that queued behind it
        public async Task Settled()
        {
            for (var round = 0; round < 3; round += 1)
            {
                await scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, Cancelled);
                await Task.Delay(TimeSpan.FromMilliseconds(10), TimeProvider.System, Cancelled);
            }
        }

        public async ValueTask DisposeAsync()
        {
            await participant.DisposeAsync();
        }
    }

    // one connection of the participant's client transports to the test's peer: what it told, how
    // it closed, what it reported, and the parcels the peer sends on it, numbered from 2
    private sealed class HeldConnection
    {
        private readonly MemoryBrokerAdapter _acceptor;
        private readonly (ulong Opener, ulong Acceptor) _pair;
        private ulong _sequence = 1;

        public HeldConnection(BrokerTransportClient client, (MemoryBrokerAdapter Acceptor, (ulong Opener, ulong Acceptor) Pair) peer)
        {
            Client = client;
            _acceptor = peer.Acceptor;
            _pair = peer.Pair;
            client.Message += (message) =>
            {
                Told.Enqueue(message.Bytes.ToArray());
            };
            client.Close += (isClean, _) =>
            {
                Closes.Enqueue(isClean);
            };
            client.Error += (reason) =>
            {
                Reported.Enqueue(reason.Message);
            };
        }

        public BrokerTransportClient Client { get; }

        public ConcurrentQueue<byte[]> Told { get; } = new();

        public ConcurrentQueue<bool> Closes { get; } = new();

        public ConcurrentQueue<string> Reported { get; } = new();

        // the first byte of each envelope told, in order
        public List<int> FirstBytes
        {
            get
            {
                return [.. Told.Select((told) =>
                {
                    return (int)told[0];
                })];
            }
        }

        // a parcel of its pair from the peer, the next of its sequence, a RESET unnumbered
        public async Task Send(BrokerParcel fields)
        {
            var isReset = fields.Kind == BrokerParcelKinds.Reset;

            if (!isReset)
            {
                _sequence += 1;
            }

            await _acceptor.Publish(new BrokerPublication
            {
                Topic = ["bead", "i", "ada"],
                Payload = BrokerParcels.Write(fields with { Opener = _pair.Opener, Acceptor = _pair.Acceptor, Sequence = isReset ? 0 : _sequence }),
            });
        }
    }

    // spec 15.22
    [Theory]
    [InlineData(100, 1)]
    [InlineData(1_800, 2)]
    [InlineData(9_000, 13)]
    public async Task Gives_every_part_of_an_authentication_the_life_of_a_credential_and_none_to_a_call_that_carries_none(int size, int parts)
    {
        var broker = new MemoryBroker(new MemoryBrokerOptions { MaximumMessageBytes = 1_024 });
        var recording = new RecordingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }));
        await using var participant = new BrokerParticipant(recording, new BrokerParticipantOptions { Heartbeat = TimeSpan.FromSeconds(30) });
        await using var serving = new BrokerParticipant(
            broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }),
            new BrokerParticipantOptions { Heartbeat = TimeSpan.FromSeconds(30) });
        var transport = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var limits = new RouterLimits { ChunkBytes = 2_048 };
        var verified = 0;
        await using var server = new Server<string>(transport, new ServerOptions
        {
            Limits = limits,
            Credentials = new Credentials
            {
                Audiences = ["api"],
                VerifyAccessToken = (request, _) =>
                {
                    var token = request.Token;
                    Volatile.Write(ref verified, token.Length);
                    return ValueTask.FromResult<System.Text.Json.JsonElement?>(
                        System.Text.Json.JsonSerializer.SerializeToElement(new
                        {
                            aud = "api",
                            exp = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 600,
                            iss = "https://issuer.example",
                            sub = "ada",
                        }));
                },
            },
        });
        var procedure = GreeterProcedures.Login;
        var service = new ServiceServer<GreeterProcedures>([procedure]);
        service.On(procedure, (request, response) =>
        {
            return response.Answer(request.Payload);
        });
        service.Offer(server);
        await transport.Start();

        await using var client = new Client<BrokerTransportClient>(participant.Client(), new ClientOptions
        {
            Limits = limits,
            AccessToken = (_) =>
            {
                return ValueTask.FromResult<string?>(new string('a', size));
            },
        });
        await client.Transport.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        var request = new ServiceClient<GreeterProcedures>([procedure], client).RequesterOf(procedure);
        var before = DataLives().Count;
        Assert.Equal("x", await request("x").WaitAsync(BrokerPair.Patience, Cancelled));
        Assert.Equal(size, Volatile.Read(ref verified));
        var measured = DataLives();
        Assert.Equal(Enumerable.Repeat<TimeSpan?>(TimeSpan.FromSeconds(60), parts).Append(null), measured.Skip(before));

        Assert.Equal("x", await request("x", new RequestOptions { Credential = Credential.None }).WaitAsync(BrokerPair.Patience, Cancelled));
        Assert.Equal([null], DataLives().Skip(measured.Count));

        List<TimeSpan?> DataLives()
        {
            return [.. recording.Publications.Zip(recording.Lives)
                .Where((pair) =>
                {
                    return BrokerParcels.Read(pair.First.Payload).Parcel is { Kind: BrokerParcelKinds.Data };
                })
                .Select((pair) => { return pair.Second.ExpiresAfter; })];
        }
    }

    [Fact]
    public async Task Gives_no_life_to_a_publication_of_an_adapter_that_offers_none()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var serving = new RecordingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        var recording = new RecordingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions
        {
            Id = "client",
            Capabilities = BrokerCapabilities.Groups | BrokerCapabilities.Will | BrokerCapabilities.NoSubscriber,
        }));
        await using var server = new BrokerParticipant(serving, new BrokerParticipantOptions { Scheduler = scheduler });
        await using var participant = new BrokerParticipant(recording, new BrokerParticipantOptions { Scheduler = scheduler });
        await using var transport = server.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var heard = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        transport.Message += (_, _) =>
        {
            heard.TrySetResult();
        };
        await transport.Start();

        await using var client = participant.Client();

        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await client.Send(new TransportMessage((byte[])[0xA1, 0x10, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x01, 0x22, 0x78, 0x22], false) { Credential = "Interop sub=ada" });
        await heard.Task.WaitAsync(BrokerPair.Patience, Cancelled);

        // * its OPEN, its credential's DATA and every other parcel asked no life of an adapter
        // that offers none; its server's, which offers one, gave none to its own parcels
        Assert.Contains(recording.Lives, (life) =>
        {
            return life.Kind == "open";
        });
        Assert.Contains(recording.Lives, (life) =>
        {
            return life.Kind == "credential";
        });
        Assert.All(recording.Lives.Concat(serving.Lives), (life) =>
        {
            Assert.Null(life.ExpiresAfter);
        });
    }

    [Fact]
    public async Task A_participant_taken_over_reports_it_connects_no_more_and_fails_each_connect_naming_it_until_it_is_started_again_spec_15_21()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = await pair.Connect();
        var closed = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var reported = new ConcurrentQueue<string>();
        var former = pair.ClientParticipant.Incarnation;

        client.Close += (isClean, _) =>
        {
            closed.TrySetResult(isClean);
        };
        pair.ClientParticipant.Error += (reason) =>
        {
            reported.Enqueue(reason.Message);
        };

        // a connect its link is taken over under fails, naming it
        var silent = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "silent" });

        await silent.Start();
        await silent.Subscribe(["bead", "s", "silent"]);

        await using var waiting = pair.ClientParticipant.Client();
        var pending = waiting.Connect(new BrokerTransportClientConnectOptions { Server = "silent", CancellationToken = Cancelled });

        await pair.Scheduler.WhenIdle();
        pair.ClientAdapter.TakeOver();
        Assert.Equal("the link of client was taken over by another link of its id as it connected", (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return pending.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);

        // * its connection closed, unclean, as at any down, and the takeover reported, once
        Assert.False(await closed.Task.WaitAsync(BrokerPair.Patience, Cancelled));
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty;
            },
            "the takeover reported");
        await pair.Scheduler.WhenIdle();
        Assert.Equal(["the link of client was taken over by another link of its id"], reported);

        // * it connects no more: no link anew, its reconnection's immediate attempt never made, and
        // a connect fails at once naming the takeover
        Assert.False(pair.ClientAdapter.IsLinked);
        Assert.False(pair.ClientParticipant.IsLinked);

        await using var refused = pair.ClientParticipant.Client();
        var failure = await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return refused.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        });

        Assert.Equal("the link of client was taken over by another link of its id, and connects no more until it is started again", failure.Message);
        Assert.False(pair.ClientAdapter.IsLinked);

        // * its application's start links it anew, another incarnation, and a connect then opens
        await pair.ClientParticipant.Start();
        Assert.True(pair.ClientParticipant.IsLinked);
        Assert.NotEqual(former, pair.ClientParticipant.Incarnation);

        await using var again = await pair.Connect();

        Assert.Equal(ReadyState.Open, again.ReadyState);
        Assert.Single(reported);
    }

    [Fact]
    public async Task Fails_a_link_that_goes_down_as_it_connects_at_its_start_or_as_it_links_anew_and_fences_it_where_another_link_of_its_id_took_it_over_then_spec_15_21()
    {
        var broker = new MemoryBroker();
        var inner = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var granting = new GrantingAdapter(inner);
        await using var participant = new BrokerParticipant(granting, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions { Delay = Immediately, MaximumAttempts = 5 },
        });
        var reported = new ConcurrentQueue<string>();
        var lost = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var links = new ConcurrentQueue<ParticipantDebugEvent>();

        participant.Error += (reason) =>
        {
            reported.Enqueue(reason.Message);
        };
        participant.Debug += (debugEvent) =>
        {
            if (debugEvent.Event == "link")
            {
                links.Enqueue(debugEvent);
            }
        };

        // * heard after its participant's own: its participant's turn is posted by then
        inner.Down += (_) =>
        {
            lost.TrySetResult();
        };

        async Task Granted()
        {
            await BrokerPair.Until(
                () =>
                {
                    return !granting.Inbox.IsEmpty;
                },
                "its inbox asked of its broker");
            Assert.True(granting.Inbox.TryDequeue(out var grant));
            grant.SetResult();
        }

        // a loss as it subscribes its inbox fails its start, though its SUBACK came
        var starting = participant.Start();

        await BrokerPair.Until(
            () =>
            {
                return !granting.Inbox.IsEmpty;
            },
            "its inbox asked of its broker");
        inner.Lose();
        await lost.Task.WaitAsync(BrokerPair.Patience, Cancelled);
        await participant.Scheduler.WhenIdle();
        await Granted();
        Assert.Equal("the link of ada went down as it connected", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        Assert.False(participant.IsLinked);
        Assert.Empty(reported);

        // * that loss, heard as its link connects, tells nothing
        Assert.Empty(links);

        // * the next start links anew
        var again = participant.Start();

        await Granted();
        await again.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.True(participant.IsLinked);

        // a takeover as it links anew fences it: reported once, and no attempt after it
        inner.Lose();
        await BrokerPair.Until(
            () =>
            {
                return !granting.Inbox.IsEmpty;
            },
            "its inbox asked anew of its broker");

        var incarnation = participant.Incarnation.ToString("x32", CultureInfo.InvariantCulture);

        inner.TakeOver();
        await BrokerPair.Until(
            () =>
            {
                return !reported.IsEmpty;
            },
            "the takeover reported");
        await Granted();
        await participant.Scheduler.WhenIdle();
        Assert.Equal(["the link of ada was taken over by another link of its id"], reported);
        Assert.Empty(granting.Inbox);
        Assert.False(participant.IsLinked);

        // * its link told down, then taken over once, as the incarnation it drew as it linked anew,
        // ending no connection
        Assert.Equal(["up", "down", "taken-over"], links.Select((debugEvent) =>
        {
            return debugEvent.State;
        }));
        Assert.Equal(incarnation, links.Last().Incarnation);
        Assert.Equal([], links.Last().Ended!);

        await using var refused = participant.Client();

        Assert.Equal("the link of ada was taken over by another link of its id, and connects no more until it is started again", (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return refused.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        })).Message);
    }

    [Fact]
    public async Task Ends_a_reconnection_bounded_to_one_attempt_by_one_that_brings_no_link_after_a_link_lost_again_as_it_subscribes_its_names_telling_its_link_down_once_and_holding_no_name()
    {
        await using var pair = await LinkingPair.Of(new LinkingPairOptions { Names = ["alpha", "beta"], MaximumAttempts = 1 });
        await using var waiting = pair.Participant.Client();
        var mark = pair.Events.Count;

        // * its relink's subscription of alpha granted, beta's held, and a connect awaiting its link
        pair.Calling.HoldsNames = true;
        pair.Inner.Lose();
        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Naming == 2;
            },
            "its relink's subscriptions asked");
        Assert.True(pair.Calling.GrantName());
        await BrokerPair.Delivered(pair.Calling.NameAnswers.First(), pair.Scheduler);

        var connecting = waiting.Connect(new BrokerTransportClientConnectOptions { Server = "alpha", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

        await BrokerPair.Drained(pair.Scheduler);
        Assert.False(connecting.IsCompleted);

        // * lost again as it connects, then its broker takes no link: its one attempt failed, its
        // reconnection ended, reported
        pair.Inner.Lose();
        pair.Calling.Refusing = true;
        await pair.Passed();
        await BrokerPair.Until(
            () =>
            {
                return !pair.Reported.IsEmpty;
            },
            "its reconnection's end reported");
        await BrokerPair.Drained(pair.Scheduler);

        const string Report = "the link of server went down, and 1 attempts did not bring it back";

        Assert.Equal([Report], WordsOf(pair.Reported));
        Assert.Equal(["down"], LinksSince(pair, mark));
        Assert.Empty(NamesSince(pair, mark));

        // * the connect awaiting its link failed at once, in that end's words, its time on a clock
        // never stepped
        Assert.Equal(Report, (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        Assert.False(pair.Participant.IsLinked);
        Assert.Empty(pair.Participant.Names);
        Assert.Equal(0, pair.Server.Gauges().Counts["names"]);
    }

    [Fact]
    public async Task Holds_an_OPEN_its_broker_hands_it_as_its_participant_subscribes_its_names_anew_and_answers_it_once_its_link_is_up_though_that_link_was_lost_first()
    {
        // * a: held unanswered as it subscribes its name anew, then answered once its link is up
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions());
            var clients = pair.ClientsOf("client");
            await using var client = clients.Client();
            var mark = await pair.Relinking();
            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(1);
            Assert.False(connecting.IsCompleted);
            Assert.Equal(["link down", "rx OPEN"], ToldSince(pair, mark));
            Assert.Equal(ParcelVerdict.Taken, pair.Events.Single((debugEvent) =>
            {
                return debugEvent is { Event: "parcel", Direction: "rx", Kind: "OPEN" };
            }).Verdict);
            Assert.Equal((0L, 1L), HalvesOf(pair.Server));

            Assert.True(pair.Calling.GrantName());
            await connecting.WaitAsync(BrokerPair.Patience, Cancelled);
            await BrokerPair.Drained(pair.Scheduler);
            Assert.Equal(ReadyState.Open, client.ReadyState);
            Assert.Equal(["link down", "rx OPEN", "interop held", "link up", "tx ACCEPT"], ToldSince(pair, mark));
        }

        // * b: lost again before up: held still, its link told down once, then answered at the next up
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions());
            var clients = pair.ClientsOf("client");
            await using var client = clients.Client();
            var closes = new ConcurrentQueue<string>();

            pair.Server.Close += (_, connectionHandle) =>
            {
                closes.Enqueue(connectionHandle);
            };

            var mark = await pair.Relinking();
            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(1);
            pair.Inner.Lose();
            await pair.Passed();
            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Naming == 2;
                },
                "its next attempt's subscription asked");
            await BrokerPair.Drained(pair.Scheduler);
            Assert.Equal(["down"], LinksSince(pair, mark));
            Assert.Empty(closes);
            Assert.Equal((0L, 1L), HalvesOf(pair.Server));
            Assert.False(connecting.IsCompleted);

            // * the lost link's answer first, then the next one's
            Assert.True(pair.Calling.GrantName());
            Assert.True(pair.Calling.GrantName());
            await connecting.WaitAsync(BrokerPair.Patience, Cancelled);
            await BrokerPair.Drained(pair.Scheduler);
            Assert.Equal(ReadyState.Open, client.ReadyState);
            Assert.Equal(["down", "up"], LinksSince(pair, mark));
        }

        // * c: answered in the order they came, before any that comes after up
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions());
            var clients = pair.ClientsOf("client");
            await using var first = clients.Client();
            await using var second = clients.Client();
            await using var third = clients.Client();
            var mark = await pair.Relinking();
            var firstConnecting = first.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(1);

            var secondConnecting = second.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(2);
            Assert.True(pair.Calling.GrantName());
            await firstConnecting.WaitAsync(BrokerPair.Patience, Cancelled);
            await secondConnecting.WaitAsync(BrokerPair.Patience, Cancelled);
            await third.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });
            await BrokerPair.Drained(pair.Scheduler);
            Assert.Equal(OpenersSince((pair, mark), ("rx", "OPEN")), OpenersSince((pair, mark), ("tx", "ACCEPT")));
            Assert.Equal(3, OpenersSince((pair, mark), ("tx", "ACCEPT")).Length);
            Assert.Equal(["link down", "rx OPEN", "rx OPEN", "interop held", "link up", "tx ACCEPT", "tx ACCEPT", "rx OPEN", "tx ACCEPT"], ToldSince(pair, mark));
        }

        // * d: never forgotten by time, its accept timeout running from its ACCEPT: an ACCEPT its
        // client's connect timed out before is reset by that client
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions());
            var clients = pair.ClientsOf("client");
            var resets = new ConcurrentQueue<string?>();

            clients.Debug += (debugEvent) =>
            {
                if (debugEvent is { Event: "parcel", Direction: "tx", Kind: "RESET" })
                {
                    resets.Enqueue(debugEvent.Opener);
                }
            };

            await using var client = clients.Client();
            var mark = await pair.Relinking();
            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(1), CancellationToken = Cancelled });

            await pair.UntilOpens(1);
            await pair.Clock.Advance(TimeSpan.FromSeconds(1));
            await Assert.ThrowsAsync<TimeoutException>(() =>
            {
                return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
            });

            // * past its server's accept timeout and a second more: held still
            await pair.Clock.Advance(TimeSpan.FromSeconds(31));
            Assert.Equal((0L, 1L), HalvesOf(pair.Server));
            Assert.Equal(["link down", "rx OPEN"], ToldSince(pair, mark));

            Assert.True(pair.Calling.GrantName());
            await BrokerPair.Until(
                () =>
                {
                    return !resets.IsEmpty;
                },
                "its client's RESET of the late ACCEPT");
            await BrokerPair.Drained(pair.Scheduler);
            Assert.Equal(["link down", "rx OPEN", "interop held", "link up", "tx ACCEPT"], ToldSince(pair, mark));
            Assert.Equal(OpenersSince((pair, mark), ("rx", "OPEN")), resets);
            Assert.Equal((0L, 0L), HalvesOf(pair.Server));
        }
    }

    [Fact]
    public async Task Lets_go_of_no_name_at_its_stop_before_its_link_is_up_one_name_granted_and_one_awaiting_its_answer_its_adapter_s_stop_ending_them()
    {
        await using var pair = await LinkingPair.Of(new LinkingPairOptions { Names = ["alpha", "beta"] });
        var mark = pair.Events.Count;

        // * its relink's subscription of alpha granted, beta's held
        pair.Calling.HoldsNames = true;
        pair.Inner.Lose();
        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Naming == 2;
            },
            "its relink's subscriptions asked");
        Assert.True(pair.Calling.GrantName());
        await BrokerPair.Delivered(pair.Calling.NameAnswers.First(), pair.Scheduler);

        var incarnation = pair.Participant.Incarnation.ToString("x32", CultureInfo.InvariantCulture);
        var before = pair.Calling.Calls.Count;

        // * its reconnection's end reported before its stopped, the stop settled after both
        await pair.Participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Single(pair.Reported);
        await BrokerPair.Drained(pair.Scheduler);

        // * its reconnection's end, then stopped, as the incarnation it drew as it linked anew; no
        // name told, and none let go of its own: its adapter's stop ends them
        Assert.Equal(["link down", "report the link of server went down, and its reconnection ended: the reconnection was cancelled", "link stopped"], ToldSince(pair, mark));

        var links = LinkEventsSince(pair, mark);

        Assert.Equal(incarnation, links[1].Incarnation);
        Assert.NotEqual(links[0].Incarnation, links[1].Incarnation);

        Assert.Equal(["stop"], CallsSince((pair.Calling, before)));

        // * beta's answer, once it comes, tells nothing
        var told = ToldSince(pair, mark);

        Assert.True(pair.Calling.GrantName());
        await BrokerPair.Delivered(pair.Calling.NameAnswered, pair.Scheduler);
        Assert.Equal(told, ToldSince(pair, mark));
        Assert.Empty(pair.Participant.Names);
    }

    [Fact]
    public async Task Tells_its_link_taken_over_once_for_a_takeover_heard_as_it_subscribes_its_names_anew_failing_at_once_a_connect_that_awaits_its_link_and_tells_it_stopped_for_one_heard_as_it_stops()
    {
        const string TakenOver = "the link of server was taken over by another link of its id";

        // * a: a takeover as it subscribes its name anew: fenced, told once, and a connect awaiting its
        // link failed at once
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions());
            await using var waiting = pair.Participant.Client();
            var mark = await pair.Relinking();
            var incarnation = pair.Participant.Incarnation.ToString("x32", CultureInfo.InvariantCulture);
            var connecting = waiting.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await BrokerPair.Drained(pair.Scheduler);
            pair.Inner.TakeOver();
            await BrokerPair.Until(
                () =>
                {
                    return !pair.Reported.IsEmpty;
                },
                "the takeover reported");
            await BrokerPair.Drained(pair.Scheduler);

            Assert.Equal(["down", "taken-over"], LinksSince(pair, mark));

            var takenOver = LinkEventsSince(pair, mark)[1];

            Assert.Equal(incarnation, takenOver.Incarnation);
            Assert.Equal([], takenOver.Ended!);
            Assert.Equal([TakenOver], WordsOf(pair.Reported));

            // * the connect awaiting its link failed at once, its time on a clock never stepped
            Assert.Equal($"{TakenOver} as it connected", (await Assert.ThrowsAsync<ConnectException>(() =>
            {
                return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
            })).Message);

            await using var refused = pair.Participant.Client();

            Assert.Equal($"{TakenOver}, and connects no more until it is started again", (await Assert.ThrowsAsync<ConnectException>(() =>
            {
                return refused.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });
            })).Message);
        }

        // * b: a takeover heard as it stops, its relink's subscription held: its stop ends the link
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions { HoldsStops = true });
            var mark = await pair.Relinking();
            var stopping = pair.Participant.Stop();

            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Stopping == 1;
                },
                "its adapter's stop asked");
            pair.Inner.TakeOver();
            await BrokerPair.Drained(pair.Scheduler);
            Assert.True(pair.Calling.ReleaseStop());
            await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
            await BrokerPair.Until(
                () =>
                {
                    return !pair.Reported.IsEmpty;
                },
                "its reconnection's end reported");
            await BrokerPair.Drained(pair.Scheduler);
            Assert.Equal(["down", "stopped"], LinksSince(pair, mark));
            Assert.Equal(["the link of server went down, and its reconnection ended: the reconnection was cancelled"], WordsOf(pair.Reported));
        }

        // * c: as b, its relink's inbox SUBSCRIBE held instead, until its adapter's stop fails it
        {
            var scheduler = new SerialScheduler();
            var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
            var inner = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
            var granting = new GrantingAdapter(inner) { HoldsStops = true };
            await using var participant = new BrokerParticipant(granting, new BrokerParticipantOptions
            {
                Scheduler = scheduler,
                Heartbeat = Timeout.InfiniteTimeSpan,
                Reconnect = new TransportClientReconnectOptions { Delay = Immediately },
            });
            var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
            var reported = Hearing(participant);
            var events = new ConcurrentQueue<ParticipantDebugEvent>();

            participant.Debug += events.Enqueue;

            async Task Granted()
            {
                await BrokerPair.Until(
                    () =>
                    {
                        return !granting.Inbox.IsEmpty;
                    },
                    "its inbox asked of its broker");
                Assert.True(granting.Inbox.TryDequeue(out var grant));
                grant.SetResult();
            }

            var starting = server.Start();

            await Granted();
            await starting.WaitAsync(BrokerPair.Patience, Cancelled);

            var mark = events.Count;

            inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return !granting.Inbox.IsEmpty;
                },
                "its relink's inbox asked of its broker");

            var stopping = participant.Stop();

            await BrokerPair.Until(
                () =>
                {
                    return !granting.Stops.IsEmpty;
                },
                "its adapter's stop asked");
            inner.TakeOver();
            await BrokerPair.Drained(scheduler);
            Assert.True(granting.Stops.TryDequeue(out var release));
            release.SetResult();
            await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
            await BrokerPair.Until(
                () =>
                {
                    return !reported.IsEmpty;
                },
                "its reconnection's end reported");
            await BrokerPair.Drained(scheduler);
            Assert.Equal(["down", "stopped"], events.Skip(mark).Where((debugEvent) =>
            {
                return debugEvent.Event == "link";
            }).Select((debugEvent) =>
            {
                return debugEvent.State;
            }));
            Assert.Equal(["the link of server went down, and its reconnection ended: the reconnection was cancelled"], WordsOf(reported));
        }
    }

    [Fact]
    public async Task Fails_its_start_stopped_as_it_started_when_its_stop_follows_a_loss_heard_as_it_subscribes_its_names()
    {
        await using var pair = await LinkingPair.Of(new LinkingPairOptions());

        // * stopped, then started again under its serving transport, its name's subscription held
        await pair.Participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);

        var mark = pair.Events.Count;

        pair.Calling.HoldsNames = true;

        var starting = pair.Participant.Start();

        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Naming == 1;
            },
            "its start's subscription asked");

        // ! its stop in the turn right behind the one that hears the loss, before its start goes on:
        // the loss heard first, the stop then
        var stopped = new TaskCompletionSource<Task>(TaskCreationOptions.RunContinuationsAsynchronously);

        pair.Inner.Down += (_) =>
        {
            pair.Scheduler.Post(() =>
            {
                stopped.TrySetResult(pair.Participant.Stop());
            });
        };
        pair.Inner.Lose();

        Assert.Equal("the participant server stopped as it started", (await Assert.ThrowsAsync<IOException>(() =>
        {
            return starting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        await (await stopped.Task.WaitAsync(BrokerPair.Patience, Cancelled)).WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Drained(pair.Scheduler);
        Assert.Equal(["stopped"], LinksSince(pair, mark));
    }

    [Fact]
    public async Task Tells_its_link_down_before_a_server_s_start_settles_whose_subscription_its_adapter_failed_after_telling_that_loss_spec_15_21_15_24()
    {
        await using var pair = await LinkingPair.Of(new LinkingPairOptions());

        // * its server stopped, then started again from a turn of its participant's, its name's
        // subscription held
        await pair.Server.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
        pair.Calling.HoldsNames = true;

        var mark = pair.Events.Count;
        var toldAsItStarted = new TaskCompletionSource<string[]>(TaskCreationOptions.RunContinuationsAsynchronously);
        var serving = await pair.Scheduler.Run(() =>
        {
            var started = pair.Server.Start();

            // ! read as the start settles, in the turn that settles it
            _ = started.ContinueWith(
                (_) =>
                {
                    toldAsItStarted.TrySetResult(LinksSince(pair, mark));
                },
                CancellationToken.None,
                TaskContinuationOptions.ExecuteSynchronously,
                TaskScheduler.Default);

            return Task.FromResult(started);
        });

        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Naming == 1;
            },
            "its start's subscription asked");

        // ! its adapter tells the loss, then fails that subscription in the loss's words, in one turn,
        // as an adapter reads its library's failure once its end was told: the participant's turn on
        // that loss comes behind it
        pair.Inner.Down += (_) =>
        {
            pair.Calling.FailName(new IOException("the link of server was lost"));
        };
        pair.Inner.Lose();

        Assert.Equal(["down"], await toldAsItStarted.Task.WaitAsync(BrokerPair.Patience, Cancelled));
        await serving.WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Empty(pair.Reported);
    }


    [Fact]
    public async Task Subscribes_again_at_its_next_link_a_name_its_broker_granted_on_a_link_lost_before_it_was_up()
    {
        await using var pair = await LinkingPair.Of(new LinkingPairOptions { Names = ["alpha", "beta"] });
        var mark = pair.Events.Count;
        var before = pair.Calling.Calls.Count;

        // * alpha granted on its relink, beta held, and that link lost again
        pair.Calling.HoldsNames = true;
        pair.Inner.Lose();
        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Naming == 2;
            },
            "its relink's subscriptions asked");
        Assert.True(pair.Calling.GrantName());
        await BrokerPair.Delivered(pair.Calling.NameAnswers.First(), pair.Scheduler);
        pair.Inner.Lose();
        await pair.Passed();
        await BrokerPair.Until(
            () =>
            {
                return pair.Calling.Naming == 3;
            },
            "its next attempt's subscriptions asked");

        // * the lost link's answer of beta, then the next link's of alpha, then of beta
        Assert.True(pair.Calling.GrantName());
        Assert.True(pair.Calling.GrantName());
        await BrokerPair.Delivered(pair.Calling.NameAnswers.ElementAt(2), pair.Scheduler);
        Assert.True(pair.Calling.GrantName());
        await BrokerPair.Delivered(pair.Calling.NameAnswered, pair.Scheduler);
        await BrokerPair.Until(
            () =>
            {
                return LinksSince(pair, mark).Contains("up");
            },
            "its link up");
        await BrokerPair.Drained(pair.Scheduler);

        Assert.Equal(2, CallsSince((pair.Calling, before)).Count((call) =>
        {
            return call == "subscribe bead/s/alpha";
        }));
        Assert.Equal(["link down", "alpha held", "beta held", "link up"], ToldSince(pair, mark));
        Assert.Equal(["alpha", "beta"], pair.Participant.Names.Order(StringComparer.Ordinal));

        await using var client = pair.ClientsOf("client").Client();

        await client.Connect(new BrokerTransportClientConnectOptions { Server = "alpha", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });
        Assert.Equal(ReadyState.Open, client.ReadyState);
    }

    [Fact]
    public async Task Bounds_the_OPENs_it_holds_before_its_participant_s_link_is_up_as_half_open_connections_and_refuses_or_forgets_them_at_a_stop_a_takeover_or_its_reconnection_s_end()
    {
        // * a: past maximumConnectionsPerAddress, an OPEN takes the place of its id's oldest one held,
        // refused 503 at once
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions { MaximumConnectionsPerAddress = 1 });
            var clients = pair.ClientsOf("client");
            await using var first = clients.Client();
            await using var second = clients.Client();
            var mark = await pair.Relinking();
            var firstConnecting = first.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(1);

            var secondConnecting = second.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(2);
            await AssertBusy(firstConnecting);
            Assert.False(secondConnecting.IsCompleted);
            Assert.Equal((0L, 1L), HalvesOf(pair.Server));
            Assert.True(pair.Calling.GrantName());
            await secondConnecting.WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(ReadyState.Open, second.ReadyState);
            Assert.Equal(["link down", "rx OPEN", "rx OPEN", "tx REFUSE", "interop held", "link up", "tx ACCEPT"], ToldSince(pair, mark));
        }

        // * b: past maximumConnections, an OPEN takes the place of the oldest one held of any id
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions { MaximumConnections = 2 });
            await using var first = pair.ClientsOf("first").Client();
            await using var second = pair.ClientsOf("second").Client();
            await using var third = pair.ClientsOf("third").Client();
            var mark = await pair.Relinking();
            var firstConnecting = first.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(1);

            var secondConnecting = second.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(2);

            var thirdConnecting = third.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(3);
            await AssertBusy(firstConnecting);
            Assert.Equal((0L, 2L), HalvesOf(pair.Server));
            Assert.True(pair.Calling.GrantName());
            await secondConnecting.WaitAsync(BrokerPair.Patience, Cancelled);
            await thirdConnecting.WaitAsync(BrokerPair.Patience, Cancelled);
            await BrokerPair.Drained(pair.Scheduler);
            Assert.Equal(OpenersSince((pair, mark), ("rx", "OPEN"))[1..], OpenersSince((pair, mark), ("tx", "ACCEPT")));
        }

        // * c: refused 503 at its participant's stop, its adapter up, handed before its adapter's stop
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions());
            await using var client = pair.ClientsOf("client").Client();
            await pair.Relinking();

            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(1);

            var before = pair.Calling.Calls.Count;

            await pair.Participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
            await AssertBusy(connecting);

            var calls = CallsSince((pair.Calling, before)).ToList();
            var refused = calls.IndexOf("publish bead/i/client");

            Assert.InRange(refused, 0, calls.IndexOf("stop"));
            Assert.Equal((0L, 0L), HalvesOf(pair.Server));
        }

        // * d: forgotten at a takeover, telling nothing: its client's connect times out in its own time
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions());
            await using var client = pair.ClientsOf("client").Client();
            var mark = await pair.Relinking();
            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(1);
            pair.Inner.TakeOver();
            await BrokerPair.Until(
                () =>
                {
                    return !pair.Reported.IsEmpty;
                },
                "the takeover reported");
            await AssertForgotten((pair, mark), connecting);
        }

        // * e: forgotten at its reconnection's end, telling nothing
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions { MaximumAttempts = 1 });
            await using var client = pair.ClientsOf("client").Client();
            var mark = await pair.Relinking();
            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(1);
            pair.Inner.Lose();
            pair.Calling.Refusing = true;
            await pair.Passed();
            await BrokerPair.Until(
                () =>
                {
                    return !pair.Reported.IsEmpty;
                },
                "its reconnection's end reported");
            await AssertForgotten((pair, mark), connecting);
        }
    }

    [Fact]
    public async Task Answers_a_start_called_as_its_participant_subscribes_its_names_anew_before_its_link_is_up()
    {
        await using var pair = await LinkingPair.Of(new LinkingPairOptions());
        var mark = await pair.Relinking();

        // * settled at once, sharing its first start, its link not up yet
        var starting = pair.Participant.Start();

        await BrokerPair.Drained(pair.Scheduler);
        Assert.True(starting.IsCompletedSuccessfully, "the start settled");
        Assert.False(pair.Participant.IsLinked);

        Assert.True(pair.Calling.GrantName());
        await BrokerPair.Until(
            () =>
            {
                return LinksSince(pair, mark).Contains("up");
            },
            "its link up");
        Assert.True(pair.Participant.IsLinked);
    }

    [Fact]
    public async Task Keeps_an_OPEN_held_as_its_link_connects_when_its_adapter_fails_a_name_s_subscription_after_telling_its_loss_reports_nothing_and_answers_that_OPEN_at_the_next_link_s_up_spec_15_21()
    {
        var lost = new IOException("the link of server went down");

        // * its loss told, then its name's subscription failed, in one turn of its participant's, so
        // that the failure's continuation runs there at once: the next link's up answers the OPEN
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions());
            var clients = pair.ClientsOf("client");
            await using var client = clients.Client();
            var mark = await pair.Relinking();
            var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(60), CancellationToken = Cancelled });

            await pair.UntilOpens(1);
            await pair.Scheduler.Run(() =>
            {
                pair.Inner.Lost(new BrokerDown());
                Assert.True(pair.Calling.FailName(lost));

                return Task.CompletedTask;
            });
            await pair.Passed();
            await BrokerPair.Until(
                () =>
                {
                    return pair.Calling.Naming == 1;
                },
                "its name asked on its next attempt");
            await BrokerPair.Drained(pair.Scheduler);
            Assert.Equal((0L, 1L), HalvesOf(pair.Server));
            Assert.False(connecting.IsCompleted);

            Assert.True(pair.Calling.GrantName());
            await connecting.WaitAsync(BrokerPair.Patience, Cancelled);
            await BrokerPair.Drained(pair.Scheduler);
            Assert.Equal(ReadyState.Open, client.ReadyState);
            Assert.Equal(["link down", "rx OPEN", "interop held", "link up", "tx ACCEPT"], ToldSince(pair, mark));
            Assert.Empty(pair.Reported);
        }

        // * taken over, then its name's subscription failed in the same turn: told taken over, never
        // up, its takeover alone reported
        {
            await using var pair = await LinkingPair.Of(new LinkingPairOptions());
            var mark = await pair.Relinking();
            var asked = NamesAsked(pair.Calling).Length;

            await pair.Scheduler.Run(() =>
            {
                pair.Inner.Lost(new BrokerDown { IsTakenOver = true });
                Assert.True(pair.Calling.FailName(lost));

                return Task.CompletedTask;
            });
            await BrokerPair.Drained(pair.Scheduler);
            Assert.Equal(["down", "taken-over"], LinksSince(pair, mark));
            Assert.Equal(["the link of server was taken over by another link of its id"], WordsOf(pair.Reported));
            Assert.Equal((0, asked), (pair.Calling.Naming, NamesAsked(pair.Calling).Length));
        }
    }

    [Fact]
    public async Task Ends_its_adapter_s_link_before_an_attempt_fails_on_its_inbox_s_subscription_so_that_its_next_start_and_its_next_attempt_link_anew_spec_15_21()
    {
        const string Refusal = "the broker of ada refused the subscription to bead/i/ada: 0x87";
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var refusing = 0;
        var calling = new CallingAdapter(adapter)
        {
            // * its inbox refused while the test says so, its adapter's link left up
            AtSubscribe = (topic) =>
            {
                if (topic is not [_, "i", _] || Interlocked.Decrement(ref refusing) < 0)
                {
                    return null;
                }

                return () =>
                {
                    return Task.FromException(new IOException(Refusal));
                };
            },
        };
        await using var participant = new BrokerParticipant(calling, new BrokerParticipantOptions
        {
            Scheduler = scheduler,
            Heartbeat = Timeout.InfiniteTimeSpan,
            Reconnect = new TransportClientReconnectOptions { Delay = Immediately },
        });
        var reported = Hearing(participant);
        var states = LinksOf(participant);

        // * at its start: its adapter stopped before that start fails, and the next links anew
        Volatile.Write(ref refusing, 1);
        Assert.Equal(Refusal, (await Assert.ThrowsAsync<IOException>(participant.Start)).Message);
        Assert.Equal(["start", "subscribe bead/i/ada", "stop"], calling.Calls);
        await participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.True(participant.IsLinked);
        Assert.Equal(["start", "subscribe bead/i/ada"], calling.Calls.Skip(3));

        // * as it links anew: its attempt's adapter stopped, and its next attempt links
        var from = calling.Calls.Count;

        Volatile.Write(ref refusing, 1);
        adapter.Lose();
        await BrokerPair.Until(
            () =>
            {
                return states.Contains("down") && participant.IsLinked;
            },
            "up again");
        Assert.Equal(["start", "subscribe bead/i/ada", "stop", "start", "subscribe bead/i/ada"], calling.Calls.Skip(from));
        Assert.Equal(["up", "down", "up"], states);
        Assert.Empty(reported);
    }

    [Fact]
    public async Task Reports_a_name_whose_subscription_its_adapter_fails_past_its_bound_as_it_links_anew_leaves_it_unheld_tells_up_without_it_and_asks_nothing_of_it_as_a_connection_of_its_server_opens_or_ends_spec_15_21()
    {
        const string PastBound = "the subscription of server to bead/s/beta had no SUBACK within 1000 ms, its connectTimeout";
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var inner = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
        var failing = 0;
        var calling = new CallingAdapter(inner)
        {
            // * beta failed once past its adapter's bound, its broker holding nothing of it
            AtSubscribe = (topic) =>
            {
                if (topic is not [_, "s", "beta"] || Interlocked.Exchange(ref failing, 0) != 1)
                {
                    return null;
                }

                return () =>
                {
                    return Task.FromException(new TimeoutException(PastBound));
                };
            },
        };
        await using var participant = new BrokerParticipant(calling, new BrokerParticipantOptions
        {
            Scheduler = scheduler,
            Heartbeat = Timeout.InfiniteTimeSpan,
            Reconnect = new TransportClientReconnectOptions { Delay = Immediately },
        });
        var told = new ConcurrentQueue<string>();

        participant.Debug += (debugEvent) =>
        {
            var line = debugEvent switch
            {
                { Event: "link" } => $"link {debugEvent.State}",
                { Event: "names" } => $"{debugEvent.Name} {(debugEvent.IsHeld == true ? "held" : "let go")}",
                { Event: "report" } => "report",
                _ => null,
            };

            if (line is not null)
            {
                told.Enqueue(line);
            }
        };

        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["alpha", "beta"] });
        var reported = new ConcurrentQueue<string>();

        server.Error += (reason, _) =>
        {
            reported.Enqueue(reason.Message);
        };

        await using var clientele = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }), new BrokerParticipantOptions
        {
            Scheduler = scheduler,
            Heartbeat = Timeout.InfiniteTimeSpan,
        });

        await server.Start().WaitAsync(BrokerPair.Patience, Cancelled);

        // * its link anew: beta reported in its adapter's words, unheld, and up told without it
        var from = told.Count;
        var askedFrom = NamesAsked(calling).Length;

        Volatile.Write(ref failing, 1);
        inner.Lose();
        await BrokerPair.Until(
            () =>
            {
                return told.Skip(from).Contains("link up");
            },
            "up again");
        await BrokerPair.Drained(scheduler);
        Assert.Equal([$"the name beta is not served: {PastBound}"], reported);
        Assert.Equal(["link down", "report", "alpha held", "link up"], told.Skip(from));
        Assert.Equal(["alpha"], participant.Names);
        Assert.Equal(["subscribe bead/s/alpha", "subscribe bead/s/beta"], NamesAsked(calling).Skip(askedFrom));

        // * a connection of its server that opens and ends asks nothing of it
        var leg = NamesAsked(calling).Length;
        await using var client = clientele.Client();

        await client.Connect(new BrokerTransportClientConnectOptions { Server = "alpha", CancellationToken = Cancelled });
        await client.CloseConnection();
        await BrokerPair.Drained(scheduler);

        // ! an ask of beta from that end would reach its adapter before gamma's
        await using var third = participant.Server(new BrokerTransportServerOptions { Names = ["gamma"] });

        await third.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(["subscribe bead/s/gamma"], NamesAsked(calling).Skip(leg));
        Assert.Equal(["alpha", "gamma"], participant.Names.Order(StringComparer.Ordinal));
    }

    [Fact]
    public async Task Asks_every_name_of_its_started_servers_transports_before_awaiting_any_answer_in_the_order_they_were_made_and_tells_up_once_each_is_answered_as_it_links_anew_spec_15_21()
    {
        const string Refusal = "the name b is not served: its broker refused the subscription to bead/s/b: no channel left under its channel-max";
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var inner = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });

        // * what its adapter is handed and what its participant tells, in one order
        var log = new ConcurrentQueue<string>();
        var handing = new HandingNames(inner, log);
        await using var participant = new BrokerParticipant(new CallingAdapter(inner) { AtSubscribe = handing.Answer }, new BrokerParticipantOptions
        {
            Scheduler = scheduler,
            Heartbeat = Timeout.InfiniteTimeSpan,
            Reconnect = new TransportClientReconnectOptions { Delay = Immediately },
        });

        participant.Debug += (debugEvent) =>
        {
            var line = debugEvent switch
            {
                { Event: "link" } => $"link {debugEvent.State}",
                { Event: "names" } => $"{debugEvent.Name} {(debugEvent.IsHeld == true ? "held" : "let go")}",
                { Event: "report" } => "report",
                _ => null,
            };

            if (line is not null)
            {
                log.Enqueue(line);
            }
        };

        var reported = new ConcurrentQueue<string>();

        participant.Error += (reason) =>
        {
            reported.Enqueue($"participant {reason.Message}");
        };

        // * made A, then S, then B: their creation order, which their names are asked in
        await using var first = participant.Server(new BrokerTransportServerOptions { Names = ["a1", "a2"] });
        await using var underWay = participant.Server(new BrokerTransportServerOptions { Names = ["s"] });
        await using var third = participant.Server(new BrokerTransportServerOptions { Names = ["b"] });

        foreach (var (label, server) in new[] { ("A", first), ("S", underWay), ("B", third) })
        {
            server.Error += (reason, _) =>
            {
                reported.Enqueue($"{label} {reason.Message}");
            };
        }

        try
        {
            // * B started before A: its first-start order is not its creation order
            await third.Start().WaitAsync(BrokerPair.Patience, Cancelled);
            await first.Start().WaitAsync(BrokerPair.Patience, Cancelled);

            // * leg 1: no name asked before its inbox is held, then every one at once, in their order
            var from = log.Count;

            handing.HoldsInbox = true;
            handing.HoldsNames = true;
            inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return handing.InboxAsked == 1;
                },
                "its inbox asked anew");
            await BrokerPair.Drained(scheduler);
            Assert.Empty(HandedSince((log, from)));
            handing.HoldsInbox = false;
            handing.GrantInbox();
            await BrokerPair.Until(
                () =>
                {
                    return HandedSince((log, from)).Length == 3;
                },
                "three names handed");
            Assert.Equal(["handed a1", "handed a2", "handed b"], HandedSince((log, from)));
            Assert.Equal(3, handing.Holding);
            Assert.DoesNotContain("link up", log.Skip(from));

            // * b answered first, then a2, each held before the next answer goes, so that the order
            // its broker acknowledged them in is the test's
            handing.AnswerEach(["b"]);
            await BrokerPair.Until(
                () =>
                {
                    return participant.Names.Contains("b");
                },
                "b held");
            handing.AnswerEach(["a2"]);
            await BrokerPair.Until(
                () =>
                {
                    return participant.Names.Contains("a2");
                },
                "a2 held");
            await BrokerPair.Drained(scheduler);
            Assert.DoesNotContain("link up", log.Skip(from));
            handing.AnswerEach(["a1"]);
            await BrokerPair.Until(
                () =>
                {
                    return log.Skip(from).Contains("link up");
                },
                "up again");
            Assert.Equal(["link down", "handed a1", "handed a2", "handed b", "b held", "a2 held", "a1 held", "link up"], log.Skip(from));

            // * leg 2: a capacity of two refuses the last name in that order, reported on B alone,
            // and up goes without it
            from = log.Count;
            handing.HoldsNames = false;
            handing.Capacity = 2;
            inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return log.Skip(from).Contains("link up");
                },
                "up without b");
            await BrokerPair.Drained(scheduler);
            Assert.Equal([$"B {Refusal}"], reported);
            Assert.Equal(["link down", "handed a1", "handed a2", "handed b", "report", "a1 held", "a2 held", "link up"], log.Skip(from));
            Assert.Equal(["a1", "a2"], participant.Names.Order(StringComparer.Ordinal));

            // * leg 3: a start under way's name after up, A's and B's asked first
            handing.Capacity = int.MaxValue;
            await participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
            from = log.Count;
            handing.HoldsNames = true;

            var starting = underWay.Start();

            await BrokerPair.Until(
                () =>
                {
                    return HandedSince((log, from)).Length == 3;
                },
                "three names handed");
            await BrokerPair.Drained(scheduler);
            Assert.Equal(["handed a1", "handed a2", "handed b"], HandedSince((log, from)));

            foreach (var name in new[] { "a1", "a2", "b" })
            {
                handing.AnswerEach([name]);
                await BrokerPair.Until(
                    () =>
                    {
                        return participant.Names.Contains(name);
                    },
                    $"{name} held");
            }

            await BrokerPair.Until(
                () =>
                {
                    return HandedSince((log, from)).Length == 4;
                },
                "s handed");
            Assert.Equal(["handed a1", "handed a2", "handed b", "a1 held", "a2 held", "b held", "link up", "handed s"], log.Skip(from));
            handing.AnswerEach(["s"]);
            await starting.WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.Equal(["a1", "a2", "b", "s"], participant.Names.Order(StringComparer.Ordinal));
            Assert.Equal([$"B {Refusal}"], reported);

            // * leg 4: a capacity of three refuses s, after up, and fails S's start alone, its link
            // and A's and B's names kept
            await underWay.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
            await participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
            handing.HoldsNames = false;
            handing.Capacity = 3;
            Assert.Contains("bead/s/s", (await Assert.ThrowsAsync<IOException>(() =>
            {
                return underWay.Start().WaitAsync(BrokerPair.Patience, Cancelled);
            })).Message, StringComparison.Ordinal);
            await BrokerPair.Drained(scheduler);
            Assert.Equal([$"B {Refusal}"], reported);
            Assert.Equal(ReadyState.Closed, underWay.ReadyState);
            Assert.True(participant.IsLinked, "its link kept");
            Assert.Equal(["a1", "a2", "b"], participant.Names.Order(StringComparer.Ordinal));
        }
        finally
        {
            handing.Unhold();
        }
    }

    [Fact]
    public async Task Links_anew_past_the_refusal_of_a_name_whose_started_server_stopped_as_its_answer_was_awaited_reporting_nothing_spec_15_21()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var inner = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
        var refusal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var isRefusing = false;
        var calling = new CallingAdapter(inner)
        {
            AtSubscribe = (topic) =>
            {
                if (!Volatile.Read(ref isRefusing) || topic is not [_, "s", "a"])
                {
                    return null;
                }

                return () =>
                {
                    return refusal.Task;
                };
            },
        };
        await using var participant = new BrokerParticipant(calling, new BrokerParticipantOptions
        {
            Scheduler = scheduler,
            Heartbeat = Timeout.InfiniteTimeSpan,
            Reconnect = new TransportClientReconnectOptions { Delay = Immediately },
        });
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["a"] });
        var links = new ConcurrentQueue<string>();
        var reported = new ConcurrentQueue<string>();

        participant.Debug += (debugEvent) =>
        {
            if (debugEvent.Event == "link")
            {
                links.Enqueue($"link {debugEvent.State}");
            }
        };
        participant.Error += (reason) =>
        {
            reported.Enqueue($"participant {reason.Message}");
        };
        server.Error += (reason, _) =>
        {
            reported.Enqueue($"server {reason.Message}");
        };
        await server.Start().WaitAsync(BrokerPair.Patience, Cancelled);

        var starts = StartsOf(calling);
        var from = links.Count;

        Volatile.Write(ref isRefusing, true);
        inner.Lose();
        await BrokerPair.Until(
            () =>
            {
                return calling.Calls.Count((call) =>
                {
                    return call == "subscribe bead/s/a";
                }) == 2;
            },
            "its name asked anew");

        // ! its scheduler held while its name is refused, then its server stopped: the refusal's
        // turn queued, then its stop's, so that its refusal is judged with its server closing,
        // before its stop lets its name go
        using var holding = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();

        scheduler.Post(() =>
        {
            holding.Set();
            release.Wait(BrokerPair.Patience, Cancelled);
        });
        Assert.True(holding.Wait(BrokerPair.Patience, Cancelled), "its scheduler held");
        refusal.TrySetException(new IOException("its broker refused the subscription to bead/s/a"));
        Assert.True(
            SpinWait.SpinUntil(
                () =>
                {
                    return scheduler.Queued >= 1;
                },
                BrokerPair.Patience),
            "its refusal's turn queued");

        var stopping = server.Stop();

        Assert.True(
            SpinWait.SpinUntil(
                () =>
                {
                    return scheduler.Queued >= 2;
                },
                BrokerPair.Patience),
            "its stop's turn queued behind it");
        release.Set();
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Until(
            () =>
            {
                return links.Skip(from).Contains("link up");
            },
            "up again");
        await BrokerPair.Drained(scheduler);

        // * that attempt went on: one start, up told, and nothing reported
        Assert.Equal(starts + 1, StartsOf(calling));
        Assert.Equal(["link down", "link up"], links.Skip(from));
        Assert.Empty(reported);
        Assert.True(participant.IsLinked, "linked");
    }

    [Fact]
    public async Task Reports_nothing_of_a_name_whose_subscription_its_adapter_s_stop_fails_at_a_stop_as_its_link_connects_spec_15_21()
    {
        await using var pair = await LinkingPair.Of(new LinkingPairOptions());

        pair.Calling.FailsAtStop = new IOException("the link of server stopped");

        var mark = await pair.Relinking();

        await pair.Participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
        pair.Calling.FailsAtStop = null;
        pair.Calling.HoldsNames = false;

        // * whatever its failure told would ride it before its stopped: the next up is past it
        await pair.Participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Drained(pair.Scheduler);
        Assert.Equal(["the link of server went down, and its reconnection ended: the reconnection was cancelled"], WordsOf(pair.Reported));
        Assert.Equal(["link down", "report the link of server went down, and its reconnection ended: the reconnection was cancelled", "link stopped", "interop held", "link up"], ToldSince(pair, mark));
    }

    [Fact]
    public async Task Reports_its_reconnection_s_end_before_its_stopped_at_a_stop_in_a_reconnection_s_wait_and_at_one_as_an_attempt_s_start_is_under_way_spec_15_21_debugging_13_5()
    {
        const string Ended = "the link of ada went down, and its reconnection ended: the reconnection was cancelled";

        // * in its wait: told ended before its stopped, the stop settled after both
        {
            var tapped = new ConcurrentQueue<TimeSpan>();
            await using var ada = ReconnectingAda.Of(new TransportClientReconnectOptions
            {
                Delay = new TransportClientReconnectDelay(TimeSpan.FromSeconds(10)),
                Tap = (delay, _) =>
                {
                    tapped.Enqueue(delay);
                },
            });

            await ada.Participant.Start();
            ada.Calling.Refusing = true;
            ada.Inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return tapped.Count == 1;
                },
                "wait: its first wait told");
            await ada.Participant.Stop().WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            Assert.Equal(["up", "down", $"report: {Ended}", "stopped"], ada.Told);
        }

        // * as an attempt's start is under way: the same order, though its adapter's stop lets no
        // other turn in
        {
            await using var ada = ReconnectingAda.Of(new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.FromSeconds(10)) }, stopsAtOnce: true);

            await ada.Participant.Start();
            ada.Calling.HoldingStarts = true;
            ada.Inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return ada.Calling.Holding == 1;
                },
                "attempt: its attempt's start held");

            var stopping = ada.Participant.Stop();

            Assert.True(ada.Calling.Release());
            await stopping.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            Assert.Equal(["up", "down", $"report: {Ended}", "stopped"], ada.Told);
        }

        // * once its reconnection ran out: a stop as a start is under way awaits none, stopped once
        {
            await using var ada = ReconnectingAda.Of(new TransportClientReconnectOptions { Delay = Immediately, MaximumAttempts = 1 });

            await ada.Participant.Start();
            ada.Calling.Refusing = true;
            ada.Inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return ada.Told.Count == 3;
                },
                "ran out: its end reported");
            ada.Calling.Refusing = false;
            ada.Calling.HoldingStarts = true;

            var starting = ada.Participant.Start();

            await BrokerPair.Until(
                () =>
                {
                    return ada.Calling.Holding == 1;
                },
                "ran out: its start held");

            var stopping = ada.Participant.Stop();

            Assert.True(ada.Calling.Release());
            await stopping.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            await ada.Participant.Scheduler.WhenIdle();
            Assert.Equal("the participant ada stopped as it started", (await Assert.ThrowsAsync<IOException>(() =>
            {
                return starting.WaitAsync(BrokerPair.Patience, TestContext.Current.CancellationToken);
            })).Message);
            Assert.Equal(["up", "down", "report: the link of ada went down, and 1 attempts did not bring it back", "stopped"], ada.Told);
        }
    }

    [Fact]
    public async Task Counts_a_peer_s_departure_once_its_broker_holds_that_subscription_never_while_it_is_asked_nor_once_it_is_refused_debugging_13_8()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        var inner = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
        var grants = new ConcurrentQueue<TaskCompletionSource>();

        // * peer's withheld until the test grants it; other's refused
        async Task Withheld(IReadOnlyList<string> topic)
        {
            var grant = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            grants.Enqueue(grant);
            await grant.Task;
            await inner.Subscribe(topic);
        }

        var calling = new CallingAdapter(inner)
        {
            AtSubscribe = (topic) =>
            {
                if (topic is not [_, "d", var id])
                {
                    return null;
                }

                return () =>
                {
                    return id == "other" ? Task.FromException(new IOException("the broker of server refused the subscription to bead/d/other: 0x87")) : Withheld(topic);
                };
            },
        };
        var options = new BrokerParticipantOptions { Scheduler = scheduler, Heartbeat = Timeout.InfiniteTimeSpan };
        await using var participant = new BrokerParticipant(calling, options);
        await using var server = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        await using var peer = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" }), options);
        await using var other = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "other" }), options);

        long Departures()
        {
            return participant.Gauges().Counts["departures"];
        }

        await server.Start();
        await using var peerClient = peer.Client();

        await peerClient.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await BrokerPair.Until(
            () =>
            {
                return grants.Count == 1;
            },
            "its departure asked");
        await BrokerPair.Drained(scheduler);
        Assert.Equal(0, Departures());

        Assert.True(grants.TryDequeue(out var granting) && granting.TrySetResult());
        await BrokerPair.Drained(scheduler);
        Assert.Equal(1, Departures());

        await using var otherClient = other.Client();

        await otherClient.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await BrokerPair.Drained(scheduler);
        Assert.Equal((1L, 2L), (Departures(), participant.Gauges().Counts["connections"]));
    }

    // each subscription or let-go of a server's name its participant asked of it, in order
    private static string[] NamesAsked(CallingAdapter calling)
    {
        return [.. calling.Calls.Where((call) =>
        {
            return call.StartsWith("subscribe bead/s/", StringComparison.Ordinal) || call.StartsWith("unsubscribe bead/s/", StringComparison.Ordinal);
        })];
    }

    // a participant ada over its own memory broker, on one scheduler with it, its starts held or
    // refused as the test says, reconnecting as it is given: what its trace tells of its link and its
    // reports, in order
    private sealed class ReconnectingAda : IAsyncDisposable
    {
        private ReconnectingAda((TransportClientReconnectOptions Reconnect, bool StopsAtOnce) given)
        {
            var reconnect = given.Reconnect;
            var scheduler = new SerialScheduler();
            var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });

            Inner = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
            Calling = new CallingAdapter(Inner) { StopsAtOnce = given.StopsAtOnce };
            Participant = new BrokerParticipant(Calling, new BrokerParticipantOptions { Scheduler = scheduler, Heartbeat = Timeout.InfiniteTimeSpan, Reconnect = reconnect });
            Participant.Debug += (debugEvent) =>
            {
                if (debugEvent.Event == "link")
                {
                    Told.Enqueue(debugEvent.State!);
                }
                else if (debugEvent.Event == "report")
                {
                    Told.Enqueue($"report: {debugEvent.Report}");
                }
            };
            Participant.Error += (_) =>
            {
            };
        }

        public MemoryBrokerAdapter Inner { get; }

        public CallingAdapter Calling { get; }

        public BrokerParticipant Participant { get; }

        public ConcurrentQueue<string> Told { get; } = new();

        // `stopsAtOnce`: its adapter's stop settled as it is called, so that nothing of it lets
        // another turn in before its stopped
        public static ReconnectingAda Of(TransportClientReconnectOptions reconnect, bool stopsAtOnce = false)
        {
            return new ReconnectingAda((reconnect, stopsAtOnce));
        }

        public async ValueTask DisposeAsync()
        {
            Calling.HoldingStarts = false;

            while (Calling.Release())
            {
            }

            await Participant.DisposeAsync();
        }
    }

    // a connect refused 503 busy, naming it
    private static async Task AssertBusy(Task connecting)
    {
        var refused = Assert.IsType<BrokerRefusedException>((await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).InnerException);

        Assert.Equal(("busy", (int?)503), (refused.Refusal.Reason, refused.Refusal.Status));
    }

    // an OPEN it held, forgotten telling nothing: no ACCEPT or REFUSE sent, no place held, and its
    // client's connect timed out only once its clock passes its time
    private static async Task AssertForgotten((LinkingPair Pair, int Mark) since, Task connecting)
    {
        var (pair, mark) = since;

        await BrokerPair.Drained(pair.Scheduler);
        Assert.DoesNotContain(ToldSince(pair, mark), (told) =>
        {
            return told is "tx ACCEPT" or "tx REFUSE";
        });
        Assert.Equal((0L, 0L), HalvesOf(pair.Server));
        Assert.False(connecting.IsCompleted);
        await pair.Clock.Advance(TimeSpan.FromSeconds(60));
        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        });
    }

    private static (long Connections, long HalfOpen) HalvesOf(BrokerTransportServer server)
    {
        var counts = server.Gauges().Counts;

        return (counts["connections"], counts["halfOpen"]);
    }

    private static ParticipantDebugEvent[] LinkEventsSince(LinkingPair pair, int mark)
    {
        return [.. pair.Events.Skip(mark).Where((debugEvent) =>
        {
            return debugEvent.Event == "link";
        })];
    }

    private static string[] LinksSince(LinkingPair pair, int mark)
    {
        return [.. LinkEventsSince(pair, mark).Select((debugEvent) =>
        {
            return debugEvent.State!;
        })];
    }

    private static string[] NamesSince(LinkingPair pair, int mark)
    {
        return [.. ToldSince(pair, mark).Where((told) =>
        {
            return told.EndsWith(" held", StringComparison.Ordinal) || told.EndsWith(" let-go", StringComparison.Ordinal);
        })];
    }

    // what its trace told since `mark`, each in a word: its link's states, its names held or let go,
    // each OPEN it took, each ACCEPT and REFUSE it sent, and each report
    private static string[] ToldSince(LinkingPair pair, int mark)
    {
        return [.. pair.Events.Skip(mark).Select((debugEvent) =>
        {
            return debugEvent switch
            {
                { Event: "link" } => $"link {debugEvent.State}",
                { Event: "names" } => $"{debugEvent.Name} {(debugEvent.IsHeld == true ? "held" : "let-go")}",
                { Event: "report" } => $"report {debugEvent.Report}",
                { Event: "parcel", Direction: "rx", Kind: "OPEN" } => "rx OPEN",
                { Event: "parcel", Direction: "tx", Kind: "ACCEPT" or "REFUSE" } => $"tx {debugEvent.Kind}",
                _ => null,
            };
        }).OfType<string>()];
    }

    // the opener's half of each parcel of a direction and kind its trace told since `mark`
    private static string?[] OpenersSince((LinkingPair Pair, int Mark) since, (string Direction, string Kind) parcels)
    {
        return [.. since.Pair.Events.Skip(since.Mark).Where((debugEvent) =>
        {
            return debugEvent.Event == "parcel" && debugEvent.Direction == parcels.Direction && debugEvent.Kind == parcels.Kind;
        }).Select((debugEvent) =>
        {
            return debugEvent.Opener;
        })];
    }

    // how a linking pair is built: the names its server's transport serves and its bounds, the
    // attempts its reconnection makes, without end unless given, and whether its adapter holds its
    // stops
    private sealed record LinkingPairOptions
    {
        public IReadOnlyList<string> Names { get; init; } = ["interop"];

        public int MaximumConnections { get; init; } = 10_000;

        public int MaximumConnectionsPerAddress { get; init; } = 64;

        public int? MaximumAttempts { get; init; }

        public bool HoldsStops { get; init; }
    }

    // a participant `server` over an adapter of the test's, on one scheduler with its broker and one
    // stepping clock, no heartbeat, linked again at once once lost, its server's transport serving
    // its names, started; what its trace tells and what it reports; and each participant of the
    // clients the test asks for, on that broker, scheduler and clock. Its scheduler's idle is its
    // drain: a reconnection awaiting a held answer is covered, and never idle
    private sealed class LinkingPair : IAsyncDisposable
    {
        private readonly List<BrokerParticipant> _clients = [];

        private readonly ConcurrentQueue<TimeSpan> _waits = new();

        private LinkingPair(LinkingPairOptions options)
        {
            Clock = new SteppingClock(DateTimeOffset.UnixEpoch)
            {
                Settle = () =>
                {
                    return BrokerPair.Drained(Scheduler);
                },
            };
            Broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = Scheduler });
            Inner = Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
            Calling = new CallingAdapter(Inner) { HoldsStops = options.HoldsStops };
            Participant = new BrokerParticipant(Calling, new BrokerParticipantOptions
            {
                Scheduler = Scheduler,
                Clock = Clock,
                Heartbeat = Timeout.InfiniteTimeSpan,
                Reconnect = new TransportClientReconnectOptions
                {
                    Delay = Immediately,
                    MaximumAttempts = options.MaximumAttempts,
                    Tap = (delay, _) =>
                    {
                        _waits.Enqueue(delay);
                    },
                },
            });
            Server = Participant.Server(new BrokerTransportServerOptions
            {
                Names = options.Names,
                MaximumConnections = options.MaximumConnections,
                MaximumConnectionsPerAddress = options.MaximumConnectionsPerAddress,
            });
            Reported = Hearing(Participant);
            Participant.Debug += Events.Enqueue;
        }

        public SerialScheduler Scheduler { get; } = new();

        public SteppingClock Clock { get; }

        public MemoryBroker Broker { get; }

        public MemoryBrokerAdapter Inner { get; }

        public CallingAdapter Calling { get; }

        public BrokerParticipant Participant { get; }

        public BrokerTransportServer Server { get; }

        public ConcurrentQueue<Exception> Reported { get; }

        public ConcurrentQueue<ParticipantDebugEvent> Events { get; } = new();

        public static async Task<LinkingPair> Of(LinkingPairOptions options)
        {
            var pair = new LinkingPair(options);

            await pair.Server.Start().WaitAsync(BrokerPair.Patience, Cancelled);

            return pair;
        }

        // a participant of its own, of `id`, on its broker, scheduler and clock, no heartbeat
        public BrokerParticipant ClientsOf(string id)
        {
            var clients = new BrokerParticipant(Broker.Adapter(new MemoryBrokerAdapterOptions { Id = id }), new BrokerParticipantOptions
            {
                Scheduler = Scheduler,
                Clock = Clock,
                Heartbeat = Timeout.InfiniteTimeSpan,
            });

            _clients.Add(clients);

            return clients;
        }

        // its link lost, and its relink's subscription of its name held: where its trace stood before
        public async Task<int> Relinking()
        {
            var mark = Events.Count;

            Calling.HoldsNames = true;
            Inner.Lose();
            await BrokerPair.Until(
                () =>
                {
                    return Calling.Naming == 1;
                },
                "its relink's subscription asked");

            return mark;
        }

        // lets pass the second it waits behind a link lost before its up
        public async Task Passed()
        {
            await BrokerPair.Until(
                () =>
                {
                    return _waits.Contains(TimeSpan.FromSeconds(1));
                },
                "its wait behind a link lost before its up");
            await Clock.Advance(TimeSpan.FromSeconds(1));
        }

        // until its trace told `count` OPENs taken since it was made, then its scheduler drained
        public async Task UntilOpens(int count)
        {
            await BrokerPair.Until(
                () =>
                {
                    return Events.Count((debugEvent) =>
                    {
                        return debugEvent is { Event: "parcel", Direction: "rx", Kind: "OPEN" };
                    }) >= count;
                },
                "its OPENs taken");
            await BrokerPair.Drained(Scheduler);
        }

        public async ValueTask DisposeAsync()
        {
            Calling.Unhold();

            while (Calling.ReleaseStop())
            {
            }

            foreach (var clients in _clients)
            {
                await clients.DisposeAsync();
            }

            await Participant.DisposeAsync();
        }
    }

    // what answers a participant's subscriptions in a CallingAdapter's place: each name it is handed
    // written into `log` as `handed <name>`, in their order; each name's answer held, by name, while
    // HoldsNames says so, until the test answers it; Capacity names of a link admitted, each further
    // one refused as it is handed, as an AMQP 1.0 broker's channel-max makes its adapter do (spec
    // 15.34), its inbox not counted; and its inbox's answer held while HoldsInbox says so
    private sealed class HandingNames(MemoryBrokerAdapter inner, ConcurrentQueue<string> log)
    {
        private readonly Lock _gate = new();

        private readonly Dictionary<string, TaskCompletionSource> _answers = new(StringComparer.Ordinal);

        private readonly List<TaskCompletionSource> _inbox = [];

        private bool _holdsInbox;

        private bool _holdsNames;

        private int _capacity = int.MaxValue;

        // the names its link admitted
        private int _admitted;

        public bool HoldsInbox
        {
            get
            {
                lock (_gate)
                {
                    return _holdsInbox;
                }
            }

            set
            {
                lock (_gate)
                {
                    _holdsInbox = value;
                }
            }
        }

        public bool HoldsNames
        {
            get
            {
                lock (_gate)
                {
                    return _holdsNames;
                }
            }

            set
            {
                lock (_gate)
                {
                    _holdsNames = value;
                }
            }
        }

        public int Capacity
        {
            get
            {
                lock (_gate)
                {
                    return _capacity;
                }
            }

            set
            {
                lock (_gate)
                {
                    _capacity = value;
                }
            }
        }

        // the inbox subscriptions it holds, ungranted
        public int InboxAsked
        {
            get
            {
                lock (_gate)
                {
                    return _inbox.Count;
                }
            }
        }

        // the names whose answer it holds
        public int Holding
        {
            get
            {
                lock (_gate)
                {
                    return _answers.Count;
                }
            }
        }

        // what answers `topic` in its adapter's place, or none, its adapter then passing it on
        public Func<Task>? Answer(IReadOnlyList<string> topic)
        {
            if (topic is [_, "i", _])
            {
                lock (_gate)
                {
                    // * a link's first subscription, its inbox's: its names counted anew
                    _admitted = 0;

                    if (!_holdsInbox)
                    {
                        return null;
                    }

                    var grant = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

                    _inbox.Add(grant);

                    return () =>
                    {
                        return Granted((grant.Task, topic));
                    };
                }
            }

            if (topic is not [_, "s", var name])
            {
                return null;
            }

            log.Enqueue($"handed {name}");

            lock (_gate)
            {
                if (_admitted >= _capacity)
                {
                    return () =>
                    {
                        return Task.FromException(new IOException($"its broker refused the subscription to bead/s/{name}: no channel left under its channel-max"));
                    };
                }

                _admitted += 1;

                if (!_holdsNames)
                {
                    return null;
                }

                var answer = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

                _answers[name] = answer;

                return () =>
                {
                    return Granted((answer.Task, topic));
                };
            }
        }

        // grants the inbox subscription it holds first
        public void GrantInbox()
        {
            TaskCompletionSource? grant = null;

            lock (_gate)
            {
                if (_inbox.Count > 0)
                {
                    grant = _inbox[0];
                    _inbox.RemoveAt(0);
                }
            }

            grant?.TrySetResult();
        }

        // answers each name of `names` whose answer it holds, in their order
        public void AnswerEach(IReadOnlyList<string> names)
        {
            foreach (var name in names)
            {
                TaskCompletionSource? answer;

                lock (_gate)
                {
                    _answers.Remove(name, out answer);
                }

                answer?.TrySetResult();
            }
        }

        // holds nothing from now on, and answers each it holds: what the test calls before its
        // participant's dispose, which awaits them
        public void Unhold()
        {
            List<TaskCompletionSource> held;

            lock (_gate)
            {
                _holdsInbox = false;
                _holdsNames = false;
                held = [.. _inbox, .. _answers.Values];
                _inbox.Clear();
                _answers.Clear();
            }

            foreach (var each in held)
            {
                each.TrySetResult();
            }
        }

        // its broker asked once the test answered
        private async Task Granted((Task Answer, IReadOnlyList<string> Topic) held)
        {
            await held.Answer;
            await inner.Subscribe(held.Topic);
        }
    }

    // an adapter that holds its inbox's SUBSCRIBE until the test grants it, as a SUBACK that came
    // before its link's loss was read, or until its stop fails it, as an adapter's stop fails what
    // its link awaits; each stop until the test releases it where it holds them; and passes every
    // other call on
    private sealed class GrantingAdapter(MemoryBrokerAdapter inner) : IBrokerAdapter
    {
        public ConcurrentQueue<TaskCompletionSource> Inbox { get; } = new();

        public ConcurrentQueue<TaskCompletionSource> Stops { get; } = new();

        public bool HoldsStops { get; init; }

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
            if (topic is [_, "i", _])
            {
                var grant = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

                Inbox.Enqueue(grant);
                await grant.Task;

                // * granted before its loss was read: its SUBACK came all the same
                if (!inner.IsLinked)
                {
                    return;
                }
            }

            await inner.Subscribe(topic, subscription);
        }

        public Task Unsubscribe(IReadOnlyList<string> topic)
        {
            return inner.Unsubscribe(topic);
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
            if (HoldsStops)
            {
                var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

                Stops.Enqueue(release);
                await release.Task;
            }

            while (Inbox.TryDequeue(out var held))
            {
                held.TrySetException(new IOException($"the link of {inner.Id} stopped"));
            }

            await inner.Stop();
        }
    }

    // an adapter whose publications to an inbox are written down and answered as the test says, the
    // one to ada refused and every other taken by no subscriber, and which passes every other call on
    private sealed class RefusingAdapter(MemoryBrokerAdapter inner) : IBrokerAdapter
    {
        public ConcurrentQueue<string> Inboxes { get; } = new();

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

        public Task Subscribe(IReadOnlyList<string> topic, BrokerSubscription? subscription = null)
        {
            return inner.Subscribe(topic, subscription);
        }

        public Task Unsubscribe(IReadOnlyList<string> topic)
        {
            return inner.Unsubscribe(topic);
        }

        public Task<BrokerPublished> Publish(BrokerPublication publication)
        {
            if (publication.Topic is not [_, "i", var id])
            {
                return inner.Publish(publication);
            }

            Inboxes.Enqueue(id);

            return id == "ada"
                ? Task.FromException<BrokerPublished>(new IOException("a PUBACK of 0x87, Not authorized"))
                : Task.FromResult(BrokerPublished.NoSubscriber);
        }

        public long MaximumPayloadBytes(IReadOnlyList<string> topic)
        {
            return inner.MaximumPayloadBytes(topic);
        }

        public Task Stop()
        {
            return inner.Stop();
        }
    }
}
