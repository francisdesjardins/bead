using System.Collections.Concurrent;
using System.Globalization;

namespace Bead.Tests;

/// <summary>
/// A broker's client transport (spec 15.15, 15.18): its connect's ends, refused, timed out or
/// cancelled, and its reconnection, a new connection through the same name.
/// </summary>
public sealed class BrokerTransportClientTests
{
    [Fact]
    public async Task A_dispose_between_the_open_and_the_end_of_connect_is_not_undone()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Scheduler = scheduler });
        var (peer, heard) = await PeerOf(broker);
        await using var client = participant.Client();
        var continuations = new HeldContinuations((BrokerPair.Patience, Cancelled));
        var caller = SynchronizationContext.Current;
        Task connecting;

        await participant.Start();
        SynchronizationContext.SetSynchronizationContext(continuations);
        try
        {
            connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(caller);
        }

        var opener = await OpenerOf(heard);

        await scheduler.WhenIdle();
        await peer.Publish(new BrokerPublication { Topic = Inbox, Payload = AcceptOf(opener) });
        await scheduler.WhenIdle();

        // ! run once its ACCEPT was taken, never before: whichever wait its opening had reached, one
        // continuation ends it, and the next is its connect's
        await continuations.RunOne();
        using var released = new ManualResetEventSlim(false);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        scheduler.Post(() =>
        {
            entered.SetResult();
            released.Wait(BrokerPair.Patience, Cancelled);
        });
        await entered.Task.WaitAsync(BrokerPair.Patience, Cancelled);
        try
        {
            await continuations.RunOne();
            Assert.Equal(ReadyState.Connecting, client.ReadyState);
            await client.DisposeAsync();
        }
        finally
        {
            released.Set();
        }

        await continuations.Until(connecting);

        var refused = await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return connecting;
        });

        Assert.Equal("the transport client was disposed as it connected", refused.Message);
        await BrokerPair.Until(() =>
        {
            return heard.Count == 3;
        }, "the peer receives the reset");
        var parcels = heard.ToArray();
        var reset = parcels[2];

        Assert.Equal(new[] { BrokerParcelKinds.Open, BrokerParcelKinds.Ping, BrokerParcelKinds.Reset }, parcels.Select((parcel) =>
        {
            return parcel.Kind;
        }));
        Assert.Equal((opener, Half), (reset.Opener, reset.Acceptor));
        Assert.Equal(ReadyState.Closed, client.ReadyState);
    }

    // ! the gate its connect's last turn and its dispose take is held until both wait for it, the
    // turn first: whichever takes it first then, what opened is let go of
    [Fact]
    public async Task A_dispose_as_its_connect_opens_leaves_no_connection_open_behind_it()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Scheduler = scheduler });
        var (peer, heard) = await PeerOf(broker);
        await using var client = participant.Client();
        var closes = new ConcurrentQueue<(bool IsClean, bool IsQuick)>();
        var continuations = new HeldContinuations((BrokerPair.Patience, Cancelled));
        var caller = SynchronizationContext.Current;
        var gate = (Lock)typeof(BrokerTransportClient).GetField("_gate", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!.GetValue(client)!;
        Task connecting;

        client.Close += (isClean, isQuick) =>
        {
            closes.Enqueue((isClean, isQuick));
        };
        await participant.Start();
        SynchronizationContext.SetSynchronizationContext(continuations);
        try
        {
            connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(caller);
        }

        var opener = await OpenerOf(heard);

        await scheduler.WhenIdle();
        await peer.Publish(new BrokerPublication { Topic = Inbox, Payload = AcceptOf(opener) });
        await scheduler.WhenIdle();

        // ! run once its ACCEPT was taken, never before: whichever wait its opening had reached, one
        // continuation ends it, and the next is its connect's
        await continuations.RunOne();

        using var released = new ManualResetEventSlim(false);
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var holding = Task.Run(() =>
        {
            lock (gate)
            {
                held.SetResult();
                released.Wait(BrokerPair.Patience, Cancelled);
            }
        }, Cancelled);
        Task disposing;

        await held.Task.WaitAsync(BrokerPair.Patience, Cancelled);
        try
        {
            await continuations.RunOne();
            await Task.Delay(TimeSpan.FromMilliseconds(100), Cancelled);
            disposing = Task.Run(async () =>
            {
                await client.DisposeAsync();
            }, Cancelled);
            await Task.Delay(TimeSpan.FromMilliseconds(100), Cancelled);
        }
        finally
        {
            released.Set();
        }

        await holding.WaitAsync(BrokerPair.Patience, Cancelled);
        await disposing.WaitAsync(BrokerPair.Patience, Cancelled);
        await continuations.Until(Task.WhenAny(connecting));

        if (connecting.IsFaulted)
        {
            Assert.Equal("the transport client was disposed as it connected", Assert.IsType<ConnectException>(connecting.Exception.InnerException).Message);
        }

        await BrokerPair.Until(() =>
        {
            return heard.Any((parcel) =>
            {
                return parcel.Kind is BrokerParcelKinds.Close or BrokerParcelKinds.Reset;
            });
        }, "the peer hears the connection's end");
        await BrokerPair.Drained(scheduler);
        await BrokerPair.Drained(scheduler);
        Assert.Equal(ReadyState.Closed, client.ReadyState);

        // opened, it is closed cleanly and tells it; failed, it is reset and tells nothing
        Assert.Equal(connecting.IsFaulted ? [] : [(true, false)], closes);
        Assert.Equal(connecting.IsFaulted ? BrokerParcelKinds.Reset : BrokerParcelKinds.Close, heard.Last().Kind);
    }

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    [Fact]
    public async Task Fails_a_connect_refused_or_past_its_time_or_cancelled_and_refuses_what_it_cannot_take()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var broker = new MemoryBroker(new MemoryBrokerOptions { Clock = clock });
        await using var ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Clock = clock });
        var silent = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "silent" });
        var opens = 0;
        await using var client = ada.Client();

        silent.Message += (message) =>
        {
            message.Settle();
            Interlocked.Increment(ref opens);
        };

        // nothing serves the name: its broker says so, and the connect fails at once, its refusal
        // the inner exception
        var failed = await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return client.Connect(new BrokerTransportClientConnectOptions { Server = "nobody", CancellationToken = Cancelled });
        });
        var refused = Assert.IsType<BrokerRefusedException>(failed.InnerException);

        Assert.Equal((BrokerRefusal.NoSubscriber, (int?)null), (refused.Refusal.Reason, refused.Refusal.Status));
        Assert.Equal("no participant serves the name: no-subscriber", refused.Message);

        // one that serves it and never answers: past its time, on the clock given
        await silent.Start();
        await silent.Subscribe(["bead", "s", "interop"]);

        var timing = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(1), CancellationToken = Cancelled });

        Assert.True(SteppingClock.IsEarliest(await clock.UntilEarliest(TimeSpan.FromSeconds(1), BrokerPair.Patience), TimeSpan.FromSeconds(1)));
        await BrokerPair.Until(
            () =>
            {
                return Volatile.Read(ref opens) == 1;
            },
            "its OPEN reaches the name");
        await clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal("timed out after 1000ms", (await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return timing.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        Assert.Equal(TimeSpan.FromSeconds(10), new BrokerTransportClientConnectOptions { Server = "interop" }.Timeout);

        // then given up by its token
        using var cancelling = new CancellationTokenSource();
        var cancelled = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = cancelling.Token });

        await BrokerPair.Until(
            () =>
            {
                return Volatile.Read(ref opens) == 2;
            },
            "its OPEN reaches the name");
        await cancelling.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return cancelled.WaitAsync(BrokerPair.Patience, Cancelled);
        });
        Assert.Equal(ReadyState.Closed, client.ReadyState);

        // what it cannot take, refused before anything moves
        foreach (var server in new[] { "", "a.b", new string('x', 65) })
        {
            await Assert.ThrowsAsync<ArgumentException>(() =>
            {
                return client.Connect(new BrokerTransportClientConnectOptions { Server = server, CancellationToken = Cancelled });
            });
        }

        // closed by a connect that started and failed: a send fails as a disconnection, a close by
        // its state (debugging 9.7)
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return client.Send(new TransportMessage((byte[])[1], false));
        });
        Assert.Equal(ReadyState.Closed, (await Assert.ThrowsAsync<ReadyStateException>(() =>
        {
            return client.CloseConnection();
        })).Got);
        Assert.Equal((true, false), (client.Carries("Bearer token"), client.Carries(" padded")));
        Assert.Equal(2, opens);
    }

    // debugging 9.7
    [Fact]
    public async Task Refuses_a_send_by_its_ready_state_before_the_open_and_as_a_disconnection_after_it_in_each_state_it_holds()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        await using var ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Scheduler = scheduler });

        // * a server of the test's own, which answers an OPEN only as the test does
        var (peer, heard) = await PeerOf(broker);
        await using var client = ada.Client();
        var refusals = new List<string>();

        // never connected
        refusals.Add(await SendRefusals.Of(client));

        // connecting, its OPEN unanswered
        var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        var opener = await OpenerOf(heard);

        refusals.Add(await SendRefusals.Of(client));
        await peer.Publish(new BrokerPublication { Topic = Inbox, Payload = AcceptOf(opener) });
        await connecting.WaitAsync(BrokerPair.Patience, Cancelled);

        // open, the send going
        refusals.Add(await SendRefusals.Of(client));

        // closing left out: its close, a CLOSE or a RESET, is closed as it is asked
        await client.CloseConnection();
        refusals.Add(await SendRefusals.Of(client));

        // reconnecting, its OPEN unanswered, then ended by its token
        using var ending = new CancellationTokenSource();
        var reconnecting = client.Reconnect(new TransportClientReconnectOptions { CancellationToken = ending.Token });

        await BrokerPair.Until(
            () =>
            {
                return heard.Count((parcel) =>
                {
                    return parcel.Kind == BrokerParcelKinds.Open;
                }) == 2;
            },
            "its second OPEN reaches the name");
        refusals.Add(await SendRefusals.Of(client));
        await ending.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(BrokerPair.Patience, Cancelled);
        });

        // closed by a connect that started and failed: nothing serves its name, its broker says so
        await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return client.Connect(new BrokerTransportClientConnectOptions { Server = "nobody", CancellationToken = Cancelled });
        });
        refusals.Add(await SendRefusals.Of(client));

        // * each dispose on a client of its own, a dispose being final: read as it settles, with
        // nothing awaited between, it leaves the client closed whatever its state (spec 15.15)
        foreach (var state in new[] { "never connected", "connecting", "reconnecting" })
        {
            var heldScheduler = new SerialScheduler();
            var heldBroker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = heldScheduler });
            await using var owner = new BrokerParticipant(heldBroker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Scheduler = heldScheduler });
            var (heldPeer, heldHeard) = await PeerOf(heldBroker);
            await using var disposed = owner.Client();
            var heldTarget = new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled };
            var closes = 0;
            var interrupted = Task.CompletedTask;

            if (state == "connecting")
            {
                // its OPEN unanswered
                interrupted = disposed.Connect(heldTarget);
                await OpenerOf(heldHeard);
            }
            else if (state == "reconnecting")
            {
                // its attempt's OPEN unanswered
                var opening = disposed.Connect(heldTarget);

                await heldPeer.Publish(new BrokerPublication { Topic = Inbox, Payload = AcceptOf(await OpenerOf(heldHeard)) });
                await opening.WaitAsync(BrokerPair.Patience, Cancelled);
                interrupted = disposed.Reconnect();
                await BrokerPair.Until(
                    () =>
                    {
                        return heldHeard.Count((parcel) =>
                        {
                            return parcel.Kind == BrokerParcelKinds.Open;
                        }) == 2;
                    },
                    "its attempt's OPEN reaches the name");
            }

            disposed.Close += (_, _) =>
            {
                Interlocked.Increment(ref closes);
            };
            await disposed.DisposeAsync();

            Assert.Equal((state, ReadyState.Closed), (state, disposed.ReadyState));
            refusals.Add(await SendRefusals.Of(disposed));

            // what it cut short ends, failed as disposed or cancelled, and a turn past it moves nothing
            if (state == "connecting")
            {
                await Assert.ThrowsAsync<ConnectException>(() =>
                {
                    return interrupted.WaitAsync(BrokerPair.Patience, Cancelled);
                });
            }
            else if (state == "reconnecting")
            {
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                {
                    return interrupted.WaitAsync(BrokerPair.Patience, Cancelled);
                });
            }

            await Task.Yield();
            Assert.Equal((state, ReadyState.Closed, 0), (state, disposed.ReadyState, Volatile.Read(ref closes)));
        }

        Assert.Equal(
            [
                "ReadyStateException Uninitialized: the transport client is uninitialized, not open",
                "ReadyStateException Connecting: the transport client is connecting, not open",
                "sent",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is reconnecting, not open",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is closed, not open",
                "DisconnectException: the transport client is closed, not open",
            ],
            refusals);
    }

    [Fact]
    public async Task Says_whether_it_is_open_through_its_connect_its_reconnection_and_its_close()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = pair.ClientParticipant.Client();
        IRouterClientTransport transport = client;
        var reconnecting = new List<bool>();
        transport.Reconnect += () => { reconnecting.Add(transport.IsOpen); };

        Assert.False(transport.IsOpen);
        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        Assert.True(transport.IsOpen);
        await client.Reconnect(new TransportClientReconnectOptions { CancellationToken = Cancelled }).WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.True(transport.IsOpen);
        Assert.Equal([false], reconnecting);
        await client.CloseConnection();
        Assert.False(transport.IsOpen);
    }

    [Fact]
    public async Task Reconnects_through_the_name_it_serves_a_pair_drawn_anew()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = await pair.Connect();
        var before = Assert.NotNull(client.Pair);
        var reconnecting = 0;

        ((IRouterClientTransport)client).Reconnect += () =>
        {
            Interlocked.Increment(ref reconnecting);
        };

        await client.Reconnect();
        await BrokerPair.Until(
            () =>
            {
                return pair.Opened.Count == 2 && pair.Closed.Count == 1;
            },
            "the server tells the new connection open, and the one it replaced closed");

        var after = Assert.NotNull(client.Pair);

        // * a new connection through the same name, both its halves drawn anew
        Assert.Equal((ReadyState.Open, 1), (client.ReadyState, reconnecting));
        Assert.NotEqual(before.Opener, after.Opener);
        Assert.NotEqual(before.Acceptor, after.Acceptor);
        Assert.Equal(["type=BROKER;participant=client;ordinal=1", "type=BROKER;participant=client;ordinal=2"], pair.Opened);
        Assert.Equal([(false, "type=BROKER;participant=client;ordinal=1")], pair.Closed);
        Assert.Equal(1, pair.Server.Gauges().Counts["connections"]);
    }

    [Fact]
    public async Task Hands_on_an_envelope_its_server_sent_as_it_accepted_once_its_connect_opened()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        await using var ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Scheduler = scheduler });
        var (peer, heard) = await PeerOf(broker);
        await using var client = ada.Client();
        var told = new ConcurrentQueue<(ReadyState ReadyState, string Bytes)>();

        client.Message += (message) =>
        {
            told.Enqueue((client.ReadyState, Convert.ToHexString(message.Bytes.Span)));
        };

        var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        var opener = await OpenerOf(heard);

        // * its ACCEPT and an envelope after it, published in one turn: the envelope comes before its
        // connect returned, and is told once it opened
        await broker.Turn(() =>
        {
            _ = peer.Publish(new BrokerPublication { Topic = Inbox, Payload = AcceptOf(opener) });
            _ = peer.Publish(new BrokerPublication
            {
                Topic = Inbox,
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Data, Opener = opener, Acceptor = Half, Sequence = 2, Carried = (byte[])[0xA1, 0x16] }),
            });
        });
        await connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Until(
            () =>
            {
                return !told.IsEmpty;
            },
            "the envelope told");
        await scheduler.WhenIdle();
        Assert.Equal([(ReadyState.Open, "A116")], told);
    }

    // spec 15.12.17
    [Fact]
    public async Task Paused_before_its_connect_opened_holds_what_its_server_sent_and_hands_it_in_order_once_resumed()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        await using var ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Scheduler = scheduler });
        var (peer, heard) = await PeerOf(broker);
        await using var client = ada.Client();
        var told = new ConcurrentQueue<string>();

        client.Message += (message) =>
        {
            told.Enqueue(Convert.ToHexString(message.Bytes.Span));
        };

        // * a pause outlasts its connection: the connection it opens is paused as it is made
        client.Pause();

        var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        var opener = await OpenerOf(heard);

        await peer.Publish(new BrokerPublication { Topic = Inbox, Payload = AcceptOf(opener) });
        await connecting.WaitAsync(BrokerPair.Patience, Cancelled);

        foreach (var (sequence, value) in new (uint Sequence, byte Value)[] { (2, 0x01), (3, 0x02) })
        {
            await peer.Publish(new BrokerPublication
            {
                Topic = Inbox,
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Data, Opener = opener, Acceptor = Half, Sequence = sequence, Carried = (byte[])[0xA1, value] }),
            });
        }

        await scheduler.WhenIdle();

        Assert.Empty(told);
        Assert.Equal(ReadyState.Open, client.ReadyState);

        client.Resume();
        await BrokerPair.Until(
            () =>
            {
                return told.Count == 2;
            },
            "what it held told");

        Assert.Equal(["A101", "A102"], told);
    }

    [Fact]
    public async Task Fails_a_connect_its_server_refused_as_malformed_or_closed_as_it_opened_telling_no_close_and_tells_one_once_it_opened()
    {
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
        await using var ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Scheduler = scheduler });
        var (peer, heard) = await PeerOf(broker);
        await using var client = ada.Client();
        var closes = new ConcurrentQueue<(bool IsClean, bool IsQuick)>();

        client.Close += (isClean, isQuick) =>
        {
            closes.Enqueue((isClean, isQuick));
        };

        // refused 400: its refusal the inner exception, named as section 15.6 names it
        var refusing = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        await peer.Publish(new BrokerPublication
        {
            Topic = Inbox,
            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Refuse, Opener = await OpenerOf(heard), Sequence = 1, Status = 400 }),
        });

        var refused = Assert.IsType<BrokerRefusedException>((await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return refusing.WaitAsync(BrokerPair.Patience, Cancelled);
        })).InnerException);

        Assert.Equal(("the server refused the connection: 400 malformed", "malformed", (int?)400), (refused.Message, refused.Refusal.Reason, refused.Refusal.Status));

        // * accepted, then closed in the same turn, before its connect returned: the connect fails,
        // and no close is told
        heard.Clear();

        var closing = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        var opener = await OpenerOf(heard);

        await broker.Turn(() =>
        {
            _ = peer.Publish(new BrokerPublication { Topic = Inbox, Payload = AcceptOf(opener) });
            _ = peer.Publish(new BrokerPublication
            {
                Topic = Inbox,
                Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Close, Opener = opener, Acceptor = Half, Sequence = 2, Code = 1000 }),
            });
        });
        Assert.Equal("the server closed the connection as it opened", (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return closing.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        await scheduler.WhenIdle();
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.Empty(closes);

        // once it opened, its server's close is told, unclean but for 1000
        heard.Clear();

        var opening = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        var opened = await OpenerOf(heard);

        await peer.Publish(new BrokerPublication { Topic = Inbox, Payload = AcceptOf(opened) });
        await opening.WaitAsync(BrokerPair.Patience, Cancelled);
        await peer.Publish(new BrokerPublication
        {
            Topic = Inbox,
            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Close, Opener = opened, Acceptor = Half, Sequence = 2, Code = 1001 }),
        });
        await BrokerPair.Until(
            () =>
            {
                return !closes.IsEmpty;
            },
            "its close told");
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.Equal([(false, false)], closes);
    }

    [Fact]
    public async Task Refuses_to_send_a_credential_no_field_carries_or_what_is_no_envelope_keeping_its_connection_and_closes_it_by_a_RESET_where_its_disconnect_is_not_clean()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = await pair.Connect();

        Assert.Equal("a credential holds visible ASCII, spaces and tabs alone, none first or last (Parameter 'message')", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return client.Send(new TransportMessage((byte[])[0xA1], false) { Credential = " padded" });
        })).Message);
        // the text judged ahead of its credential
        Assert.Equal("a broker connection carries envelopes, as bytes (Parameter 'message')", (await Assert.ThrowsAsync<ArgumentException>(() =>
        {
            return client.Send(new TransportMessage("text"u8.ToArray(), true) { Credential = " padded" });
        })).Message);
        Assert.Equal(ReadyState.Open, client.ReadyState);

        // * not clean: a RESET, its server told unclean
        await client.CloseConnection(new TransportClientDisconnectOptions { IsClean = false });
        await BrokerPair.Until(
            () =>
            {
                return pair.Closed.Count == 1;
            },
            "the server tells the connection closed");
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.Equal([(false, "type=BROKER;participant=client;ordinal=1")], pair.Closed);
    }

    [Fact]
    public async Task Fails_a_connect_under_way_once_disposed_its_link_up_or_not_yet()
    {
        var broker = new MemoryBroker();
        var holding = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" })) { HoldingStarts = true };
        await using var ada = new BrokerParticipant(holding);
        var (_, heard) = await PeerOf(broker);
        const string Disposed = "the transport client was disposed as it connected";

        // * disposed before its link is up: no OPEN goes, its start held until then
        var early = ada.Client();
        var linking = early.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        await BrokerPair.Until(
            () =>
            {
                return holding.Holding == 1;
            },
            "its start is held");
        await early.DisposeAsync();
        Assert.Equal(Disposed, (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return linking.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        holding.HoldingStarts = false;
        Assert.True(holding.Release());

        // disposed as its OPEN awaits its answer, the one OPEN that went
        var client = ada.Client();
        var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        await OpenerOf(heard);
        Assert.Single(heard);
        await client.DisposeAsync();
        Assert.Equal(Disposed, (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
    }

    [Fact]
    public async Task Reports_what_a_listener_of_its_events_threw_and_tells_the_listeners_after_it()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = await pair.Connect();
        var told = new ConcurrentQueue<int>();
        var reported = new ConcurrentQueue<string>();

        client.Message += (_) =>
        {
            throw new InvalidOperationException("a message listener threw");
        };
        client.Message += (message) =>
        {
            told.Enqueue(message.Bytes.Length);
        };
        client.Error += (reason) =>
        {
            reported.Enqueue(reason.Message);
        };
        await pair.Server.Send(new TransportMessage((byte[])[0xA1, 0x16, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01], false), pair.Opened.Single());
        await BrokerPair.Until(
            () =>
            {
                return told.Count == 1 && reported.Count == 1;
            },
            "the envelope told, and the throw reported");
        Assert.Equal(["a message listener threw"], reported);
        Assert.Equal([8], told);
        Assert.Equal(ReadyState.Open, client.ReadyState);
    }

    [Fact]
    public async Task Gives_up_its_own_wait_as_its_connect_is_given_up_while_its_participant_links_a_sibling_server_s_start_kept_spec_15_21()
    {
        var calling = new CallingAdapter(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "ada" })) { HoldsStart = 0 };
        await using var participant = new BrokerParticipant(calling);
        await using var client = participant.Client();
        var server = participant.Server(new BrokerTransportServerOptions { Names = ["echo"] });
        using var giving = new CancellationTokenSource();
        var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = giving.Token });
        var starting = server.Start();

        try
        {
            await BrokerPair.Until(
                () =>
                {
                    return calling.Holding == 1;
                },
                "its adapter starting");
            await giving.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            {
                return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
            });
            Assert.Equal((false, ReadyState.Connecting), (participant.IsLinked, server.ReadyState));

            Assert.True(calling.Release());
            await starting.WaitAsync(BrokerPair.Patience, Cancelled);

            // * how long an OPEN that must not go is waited for: past the 2 s of spec 15.12
            await Task.Delay(TimeSpan.FromMilliseconds(2_500), Cancelled);
            Assert.Equal(ReadyState.Open, server.ReadyState);
            Assert.Equal(1, calling.Calls.Count((call) =>
            {
                return call == "start";
            }));
            Assert.DoesNotContain("publish bead/s/interop", calling.Calls);
        }
        finally
        {
            // ! a test that fails first would wait on it for good, its participant's dispose awaiting it
            calling.Release();
        }
    }

    [Fact]
    public async Task Refuses_a_connect_while_one_is_under_way_or_one_given_up_already()
    {
        var broker = new MemoryBroker();
        await using var ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        var (_, heard) = await PeerOf(broker);
        var client = ada.Client();

        // none held: not secure
        Assert.Equal((false, null), (client.IsSecure, client.Pair));

        // given up already: refused, nothing sent
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = new CancellationToken(true) });
        });
        Assert.Equal(ReadyState.Uninitialized, client.ReadyState);
        // and its target kept nowhere: a client never connected still
        Assert.Equal("the transport client was never connected", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect();
        })).Message);

        var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        // * one under way: a second is refused, and the first goes on
        Assert.Equal("the transport client is already connecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        })).Message);
        await OpenerOf(heard);
        await client.DisposeAsync();
        await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        });
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_what_a_connect_is_given_in_15_15_s_order_the_first_that_fails()
    {
        await using var pair = await BrokerPair.Of();
        var signal = new CancellationToken(true);
        var untimed = new BrokerTransportClientConnectOptions { Server = "not a token", Timeout = TimeSpan.Zero, CancellationToken = signal };
        var unnamed = new BrokerTransportClientConnectOptions { Server = "not a token", CancellationToken = signal };
        var other = new BrokerTransportClientConnectOptions { Server = "other", CancellationToken = signal };

        // ! a participant's dispose closes its clients: up to it, no check meets a client open
        (BrokerTransportClientConnectOptions Given, (bool Itself, bool Participant) Disposed, string Refusal)[] checks =
        [
            // its dispose before its timeout
            (untimed, (true, true), "the transport client is disposed"),

            // its timeout before its server's name
            (untimed, (false, true), "a connect's timeout is a number of milliseconds from 1 to 2147483647, or infinite for never, not 0 (Parameter 'Timeout')"),

            // its server's name before its participant's dispose
            (unnamed, (false, true), "a server's name is a token of base64url's alphabet, 1 to 64 characters, not \"not a token\" (Parameter 'given')"),

            // its participant's dispose before its signal
            (other, (false, true), "the participant ada-3 is disposed"),

            // its state before its signal
            (other, (false, false), "the transport client is already open"),
        ];

        foreach (var (index, (given, disposed, refusal)) in checks.Index())
        {
            await using var ada = new BrokerParticipant(pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = string.Create(CultureInfo.InvariantCulture, $"ada-{index}") }));
            await using var client = ada.Client();

            await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

            if (disposed.Itself)
            {
                await client.DisposeAsync();
            }

            if (disposed.Participant)
            {
                await ada.DisposeAsync();
            }

            Assert.Equal(refusal, (await Assert.ThrowsAnyAsync<Exception>(() =>
            {
                return client.Connect(given);
            })).Message);
        }

        // * its signal, on a client that connected before: its state and its kept target as they were
        await using var last = await pair.Connect();

        await last.CloseConnection();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return last.Connect(other);
        });
        Assert.Equal(ReadyState.Closed, last.ReadyState);
        await last.Reconnect(new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.Zero), CancellationToken = Cancelled });
        Assert.Equal(ReadyState.Open, last.ReadyState);
    }

    // spec 1.4
    [Fact]
    public async Task Refuses_a_fixed_delay_out_of_bounds_as_reconnect_is_called_nothing_changed()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = await pair.Connect();
        var before = client.Pair;
        var told = new ConcurrentQueue<string>();

        ((IRouterClientTransport)client).Reconnect += () =>
        {
            told.Enqueue("reconnect");
        };
        client.Close += (_, _) =>
        {
            told.Enqueue("close");
        };

        // * refused as it is called: after its state's guards, before its token
        foreach (var (delay, written) in new[]
        {
            (TimeSpan.FromTicks(4_000), "0.4"),
            (TimeSpan.FromMilliseconds(2_147_483_648), "2147483648"),
            (Timeout.InfiniteTimeSpan, "infinite"),
        })
        {
            var refused = await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
            {
                return client.Reconnect(new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(delay), CancellationToken = new CancellationToken(true) });
            });

            Assert.Equal($"a delay is 0 for at once, or a number of milliseconds from 1 to 2147483647, not {written} (Parameter 'Delay')", refused.Message);
        }

        await pair.Scheduler.WhenIdle();

        // nothing changed: open on its pair, no reconnect told and no close, at either end
        Assert.Equal((ReadyState.Open, before), (client.ReadyState, client.Pair));
        Assert.Empty(told);
        Assert.Empty(pair.Closed);

        // its state's guards first: a client never connected says so
        await using var never = pair.ClientParticipant.Client();

        Assert.Equal("the transport client was never connected", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return never.Reconnect(new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(Timeout.InfiniteTimeSpan) });
        })).Message);
    }

    [Fact]
    public async Task Refuses_a_reconnection_never_connected_under_way_while_it_connects_or_given_up_already_and_ends_closed_once_its_attempts_run_out()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = pair.ClientParticipant.Client();
        var silent = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "silent" });

        silent.Message += (message) =>
        {
            message.Settle();
        };
        await silent.Start();
        await silent.Subscribe(["bead", "s", "quiet"]);
        Assert.Equal("the transport client was never connected", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect();
        })).Message);

        // a connect to a name nobody answers, given up once refused its reconnection
        using var giving = new CancellationTokenSource();
        var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "quiet", CancellationToken = giving.Token });

        Assert.Equal("the transport client cannot reconnect while connecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect();
        })).Message);
        await giving.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        });

        // given up already: the open connection left alone
        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return client.Reconnect(new TransportClientReconnectOptions { CancellationToken = new CancellationToken(true) });
        });
        Assert.Equal(ReadyState.Open, client.ReadyState);

        // * nothing serves the name any more: a reconnection under way refuses another, and ends
        // closed once its attempts run out
        await pair.Server.Stop();
        await BrokerPair.Until(
            () =>
            {
                return client.ReadyState == ReadyState.Closed;
            },
            "its server's stop closes its connection");

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions { Delay = Briefly, MaximumAttempts = 2 });

        Assert.Equal("the transport client is already reconnecting", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return client.Reconnect();
        })).Message);
        Assert.Equal("attempt 2 reached", (await Assert.ThrowsAsync<ReconnectException>(() =>
        {
            return reconnecting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
    }

    // spec 15.21
    [Fact]
    public async Task Refuses_a_connect_or_a_reconnect_once_its_participant_is_disposed_its_state_kept_no_reconnect_told()
    {
        await using var pair = await BrokerPair.Of();
        await using var never = pair.ClientParticipant.Client();
        await using var connected = await pair.Connect();
        var (tapped, reconnect) = Tapping(TimeSpan.FromSeconds(60));
        var told = new ConcurrentQueue<string>();

        ((IRouterClientTransport)connected).Reconnect += () =>
        {
            told.Enqueue("reconnect");
        };
        await pair.ClientParticipant.DisposeAsync();
        await BrokerPair.Until(
            () =>
            {
                return connected.ReadyState == ReadyState.Closed;
            },
            "closed as its participant is disposed");

        // * a client never connected: its connect a misuse, its state and its target kept
        Assert.Equal("the participant client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return never.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        })).Message);
        Assert.Equal(ReadyState.Uninitialized, never.ReadyState);
        Assert.Equal("the transport client was never connected", (await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return never.Reconnect();
        })).Message);

        // * a client its participant's dispose closed: its reconnect a misuse, no reconnect told
        Assert.Equal("the participant client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return connected.Reconnect(reconnect);
        })).Message);
        await pair.Scheduler.WhenIdle();
        Assert.Equal(ReadyState.Closed, connected.ReadyState);
        Assert.Empty(told);
        Assert.Empty(tapped);
    }

    // spec 15.21, 1.4
    [Fact]
    public async Task Refuses_a_reconnect_for_its_participant_disposed_before_a_fixed_delay_out_of_bounds_or_a_signal_cancelled()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = await pair.Connect();

        await pair.ClientParticipant.DisposeAsync();
        await BrokerPair.Until(
            () =>
            {
                return client.ReadyState == ReadyState.Closed;
            },
            "closed as its participant is disposed");
        Assert.Equal("the participant client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return client.Reconnect(new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(Timeout.InfiniteTimeSpan), CancellationToken = new CancellationToken(true) });
        })).Message);
    }

    [Fact]
    public async Task Cancels_a_reconnection_before_its_first_attempt_when_its_start_listener_cancels()
    {
        await using var pair = await BrokerPair.Of();
        await using var client = await pair.Connect();
        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(Cancelled);
        var told = new ConcurrentQueue<string>();

        ((IRouterClientTransport)client).Reconnect += cancelling.Cancel;
        ((IRouterClientTransport)client).Reconnect += () =>
        {
            told.Enqueue("reconnect");
        };
        client.Close += (_, _) =>
        {
            told.Enqueue("close");
        };

        var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return client.Reconnect(new TransportClientReconnectOptions { MaximumAttempts = 1, CancellationToken = cancelling.Token }).WaitAsync(BrokerPair.Patience, Cancelled);
        });

        await pair.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal("the reconnection was cancelled", cancelled.Message);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        // its start told and no close, no attempt made
        Assert.Equal(["reconnect"], told);
        Assert.Single(pair.Opened);
    }

    // ! the wait's end is held in the test's context as the dispose comes: the attempt its wait wakes
    // finds a client closed (spec 15.15)
    [Fact]
    public async Task A_dispose_made_as_the_wait_of_a_reconnection_ends_reopens_no_connection()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var broker = new MemoryBroker(new MemoryBrokerOptions { Clock = clock });
        await using var ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Clock = clock });
        await using var client = ada.Client();
        var continuations = new HeldContinuations((BrokerPair.Patience, Cancelled));
        var waits = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        // its first attempt refused: nothing serves the name yet
        await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        });

        var reconnecting = continuations.Begin(() =>
        {
            return client.Reconnect(new TransportClientReconnectOptions
            {
                Delay = new TransportClientReconnectDelay(TimeSpan.FromSeconds(60)),
                Tap = (_, _) =>
                {
                    waits.SetResult();
                },
            });
        });

        await continuations.Pump(waits.Task);

        var (_, heard) = await PeerOf(broker);

        Assert.Equal(0, continuations.Count);
        await clock.Advance(TimeSpan.FromSeconds(60));
        Assert.Equal(1, continuations.Count);
        await client.DisposeAsync().AsTask().WaitAsync(BrokerPair.Patience, Cancelled);
        await continuations.Pump(Task.WhenAny(reconnecting));

        Assert.Equal(TransportReconnection.Cancelled, (await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting;
        })).Message);
        await ada.Scheduler.WhenIdle().WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Empty(heard);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
    }

    // spec 15.15, 15.21
    [Fact]
    public async Task Ends_its_reconnection_as_its_participant_stops_in_a_wait_or_in_an_attempt_no_wait_told_after_it()
    {
        // in a wait: on the test's clock, its first attempt refused at once, nothing serving the name
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var broker = new MemoryBroker(new MemoryBrokerOptions { Clock = clock });
        await using var serving = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }), new BrokerParticipantOptions { Clock = clock });
        await using var server = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        await using var ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Clock = clock });
        await using var client = ada.Client();

        await server.Start();
        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await server.Stop();
        await BrokerPair.Until(
            () =>
            {
                return client.ReadyState == ReadyState.Closed;
            },
            "closed as its server stops");

        var (waits, waiting) = Tapping(TimeSpan.FromSeconds(60));
        var inAWait = client.Reconnect(waiting);

        await BrokerPair.Until(
            () =>
            {
                return waits.Count == 1;
            },
            "its first wait told");

        var before = clock.GetUtcNow();

        await ada.Stop();

        // * ended at once, cancelled, its wait not waited out, the stop inside
        var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return inAWait.WaitAsync(BrokerPair.Patience, Cancelled);
        });

        Assert.Equal(TransportReconnection.Cancelled, cancelled.Message);
        Assert.Equal("the participant ada stopped", Assert.IsType<IOException>(cancelled.InnerException).Message);
        Assert.Equal(before, clock.GetUtcNow());
        Assert.Equal([TimeSpan.FromSeconds(60)], waits);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.False(ada.IsLinked);

        // in an attempt: its link's start held as it connects again, its participant's own
        // reconnection off
        var other = new MemoryBroker();
        await using var accepting = new BrokerParticipant(other.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var acceptor = accepting.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var bob = other.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" });
        var holding = new CallingAdapter(bob) { HoldsStart = 1 };
        await using var participant = new BrokerParticipant(holding, new BrokerParticipantOptions { Reconnects = false });
        await using var attempting = participant.Client();

        await acceptor.Start();
        await attempting.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        bob.Lose();
        await BrokerPair.Until(
            () =>
            {
                return attempting.ReadyState == ReadyState.Closed;
            },
            "closed as its link goes down");

        var (tapped, reconnect) = Tapping(TimeSpan.FromSeconds(60));
        var inAnAttempt = attempting.Reconnect(reconnect);

        await BrokerPair.Until(
            () =>
            {
                return holding.Holding == 1;
            },
            "its attempt's link held");

        var stopping = participant.Stop();

        // * its attempt fails, and its reconnection ends, cancelled, no wait told after its stop, the
        // stop inside
        var ended = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return inAnAttempt.WaitAsync(BrokerPair.Patience, Cancelled);
        });

        Assert.Equal(TransportReconnection.Cancelled, ended.Message);
        Assert.Equal("the participant bob stopped", Assert.IsType<IOException>(ended.InnerException).Message);
        Assert.True(holding.Release());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);
        await participant.Scheduler.WhenIdle();
        Assert.Empty(tapped);
        Assert.Equal(ReadyState.Closed, attempting.ReadyState);
        Assert.Equal((false, false), (participant.IsLinked, bob.IsLinked));
    }

    // spec 15.21
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Connects_over_its_participant_s_next_link_where_it_connects_again_as_its_link_s_loss_closes_it_whether_or_not_that_participant_reconnects_by_itself(bool reconnects)
    {
        var broker = new MemoryBroker();
        await using var serving = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var server = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var ada = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var calling = new CallingAdapter(ada);
        await using var participant = new BrokerParticipant(calling, new BrokerParticipantOptions { Reconnects = reconnects });
        await using var client = participant.Client();
        var again = new ConcurrentQueue<Task>();

        await server.Start();
        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        client.Close += (_, _) =>
        {
            again.Enqueue(client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled }));
        };
        ada.Lose();
        await BrokerPair.Until(
            () =>
            {
                return !again.IsEmpty;
            },
            "closed as its link goes down");
        await Assert.Single(again).WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(ReadyState.Open, client.ReadyState);

        // * a start called now shares that link
        await participant.Start();
        Assert.True(participant.IsLinked);
        Assert.Equal(2, calling.Calls.Count((call) =>
        {
            return call == "start";
        }));
    }

    // spec 15.21
    [Fact]
    public async Task Retries_its_connect_when_its_adapter_refuses_its_link_s_start_as_its_participant_s_own_reconnection_does()
    {
        var broker = new MemoryBroker();
        await using var serving = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var server = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var refusing = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "fli" })) { Refuses = 2 };
        await using var participant = new BrokerParticipant(refusing);
        await using var client = participant.Client();

        await server.Start();

        // * its connect fails as a connect, the adapter's misuse inside
        var failed = await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        });

        Assert.Equal("the link of fli is up already", failed.Message);
        Assert.Equal("the link of fli is up already", Assert.IsType<InvalidOperationException>(failed.InnerException).Message);
        Assert.Equal(ReadyState.Closed, client.ReadyState);

        // * then its reconnection tries again, and connects after one wait
        var (tapped, reconnect) = Tapping(TimeSpan.Zero);

        await client.Reconnect(reconnect).WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Single(tapped);
        Assert.Equal(ReadyState.Open, client.ReadyState);
    }

    // spec 15.21
    [Fact]
    public async Task Fails_a_connect_awaiting_its_participant_s_link_at_once_as_the_participant_stops_at_its_start_or_as_it_links_anew_stopped_as_it_connected_spec_15_21()
    {
        // at its start: its link's first start held, on the test's clock, its connect's time never
        // passed
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var broker = new MemoryBroker(new MemoryBrokerOptions { Clock = clock });
        var holding = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" })) { HoldsStart = 0 };
        await using var participant = new BrokerParticipant(holding, new BrokerParticipantOptions { Clock = clock });
        await using var client = participant.Client();
        var connecting = client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        await BrokerPair.Until(
            () =>
            {
                return holding.Holding == 1;
            },
            "its link's start held");

        var before = clock.GetTimestamp();
        var stopping = participant.Stop();

        // * it fails at once, its participant's start held still
        Assert.Equal("the participant ada stopped as it connected", (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.False(stopping.IsCompleted);
        Assert.True(holding.Release());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);

        // as it links anew: its link lost, each attempt of its own reconnection refused, and a wait of
        // 60 s never passed on the test's clock
        var bob = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "bob" });
        var refusing = new CallingAdapter(bob) { Starts = 1 };
        var (tapped, reconnect) = Tapping(TimeSpan.FromSeconds(60));
        await using var linking = new BrokerParticipant(refusing, new BrokerParticipantOptions { Clock = clock, Reconnect = reconnect });
        await using var waiting = linking.Client();

        await linking.Start();
        bob.Lose();
        await BrokerPair.Until(
            () =>
            {
                return tapped.Count == 1;
            },
            "its reconnection's wait told");

        var awaiting = waiting.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        // its reconnection's wait keeps its scheduler busy: a real pause, never its idleness
        await Task.Delay(50, Cancelled);
        Assert.False(awaiting.IsCompleted);
        await linking.Stop();

        // * it fails at once, stopped as it connected, neither its time nor the wait passed
        Assert.Equal("the participant bob stopped as it connected", (await Assert.ThrowsAsync<ConnectException>(() =>
        {
            return awaiting.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
        Assert.Equal(before, clock.GetTimestamp());
        Assert.Equal(ReadyState.Closed, waiting.ReadyState);
        Assert.False(linking.IsLinked);
    }

    // spec 15.21
    [Fact]
    public async Task Ends_a_reconnection_called_while_its_participant_stops_and_links_its_participant_anew_by_one_called_once_that_stop_settled_spec_15_21()
    {
        var broker = new MemoryBroker();
        await using var serving = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var server = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var holding = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" })) { HoldsStops = true };
        var participant = new BrokerParticipant(holding);
        await using var client = participant.Client();
        var told = 0;

        ((IRouterClientTransport)client).Reconnect += () =>
        {
            Interlocked.Increment(ref told);
        };
        await server.Start();
        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        var former = participant.Incarnation;

        // * called while its participant's stop is under way: it ends at once, cancelled, the stop
        // inside, no wait told
        var stopping = participant.Stop();

        await BrokerPair.Until(
            () =>
            {
                return holding.Stopping == 1 && client.ReadyState == ReadyState.Closed;
            },
            "its adapter's stop held, its client closed");

        var (tapped, reconnect) = Tapping(TimeSpan.FromSeconds(60));
        var ended = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return client.Reconnect(reconnect).WaitAsync(BrokerPair.Patience, Cancelled);
        });

        Assert.Equal(TransportReconnection.Cancelled, ended.Message);
        Assert.Equal("the participant ada stopped", Assert.IsType<IOException>(ended.InnerException).Message);
        Assert.Empty(tapped);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
        Assert.True(holding.ReleaseStop());
        await stopping.WaitAsync(BrokerPair.Patience, Cancelled);

        // * called once that stop settled: it links its participant anew, another incarnation
        await client.Reconnect(reconnect).WaitAsync(BrokerPair.Patience, Cancelled);
        Assert.Equal(ReadyState.Open, client.ReadyState);
        Assert.True(participant.IsLinked);
        Assert.NotEqual(former, participant.Incarnation);
        Assert.Empty(tapped);
        Assert.Equal(2, Volatile.Read(ref told));

        var disposing = participant.DisposeAsync().AsTask();

        await BrokerPair.Until(
            () =>
            {
                return holding.Stopping == 1;
            },
            "its adapter's stop held");
        Assert.True(holding.ReleaseStop());
        await disposing.WaitAsync(BrokerPair.Patience, Cancelled);
    }

    // its benches for what every client does alike: two participants of one broker on one scheduler,
    // the client's on the clock given; silent, a participant that takes the OPEN and answers nothing
    private sealed class Benches : IClientBenches
    {
        public async Task<ClientBench> Live(TimeProvider clock)
        {
            var scheduler = new SerialScheduler();
            var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
            var serving = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }), new BrokerParticipantOptions { Scheduler = scheduler });
            var server = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });

            await server.Start();

            return await Of((broker, scheduler), new BenchEnds
            {
                Clock = clock,
                Server = server,
                Release = async () =>
                {
                    await server.DisposeAsync();
                    await serving.DisposeAsync();
                },
            });
        }

        public async Task<ClientBench> Silent(TimeProvider clock)
        {
            var scheduler = new SerialScheduler();
            var broker = new MemoryBroker(new MemoryBrokerOptions { Scheduler = scheduler });
            var silent = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "silent" });
            var opens = 0;

            silent.Message += (message) =>
            {
                message.Settle();
                Interlocked.Increment(ref opens);
            };
            await silent.Start();
            await silent.Subscribe(["bead", "s", "interop"]);

            return await Of((broker, scheduler), new BenchEnds
            {
                Clock = clock,
                Reached = () =>
                {
                    return Volatile.Read(ref opens);
                },
                Release = () =>
                {
                    return Task.CompletedTask;
                },
            });
        }

        private static async Task<ClientBench> Of((MemoryBroker Broker, SerialScheduler Scheduler) over, BenchEnds ends)
        {
            var (broker, scheduler) = over;
            var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Clock = ends.Clock, Scheduler = scheduler });
            var client = participant.Client();

            await participant.Start();

            return new ClientBench(client, new ClientBenchOptions
            {
                State = () =>
                {
                    return client.ReadyState;
                },
                Connect = (call) =>
                {
                    return client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = call.Timeout, CancellationToken = call.Token });
                },
                DisposedAs = typeof(ConnectException),
                Server = ends.Server,
                Reached = ends.Reached,
                Quiet = async () =>
                {
                    await BrokerPair.Drained(scheduler);
                    await BrokerPair.Drained(scheduler);
                },
                Release = async () =>
                {
                    await participant.DisposeAsync();
                    await ends.Release();
                },
            });
        }

        private sealed record BenchEnds
        {
            public required TimeProvider Clock { get; init; }

            public IServerTransport? Server { get; init; }

            public Func<int>? Reached { get; init; }

            public required Func<Task> Release { get; init; }
        }
    }

    // spec 15.15
    [Fact]
    public Task Tells_reconnect_once_its_client_is_reconnecting_a_send_a_disconnect_a_connect_and_a_second_reconnect_its_listener_asks_are_refused_and_no_close_is_told()
    {
        return ClientContract.TellsReconnectOnceReconnecting(new Benches());
    }

    // spec 15.15
    [Fact]
    public Task A_dispose_made_by_a_listener_of_reconnect_leaves_its_client_closed_the_reconnection_cancelled()
    {
        return ClientContract.DisposedByAListenerOfReconnect(new Benches());
    }

    // spec 15.15
    [Fact]
    public Task Closes_what_the_last_attempt_of_a_reconnection_opened_as_it_was_ended_and_nothing_its_client_opened_since()
    {
        return ClientContract.ClosesWhatTheLastAttemptOpened(new Benches());
    }

    // spec 15.15
    [Fact]
    public Task Fails_a_connect_whose_timeout_its_clock_cannot_arm_its_client_closed_its_server_never_reached()
    {
        return ClientContract.FailsAConnectItsClockCannotArm(new Benches());
    }

    // spec 15.15
    private enum BrokerWait
    {
        Link,
        Answer,
        Publication,
        Opening,
    }

    private enum BrokerEnd
    {
        Cancel,
        CancelAsync,
        Dispose,
        Timeout,
        Stop,
        Refuse,
        Reset,
        NoSubscriber,
        BrokerRefusal,
    }

    private sealed record BrokerEnding(BrokerWait Wait, BrokerEnd First)
    {
        public BrokerEnd? Second { get; init; }
    }

    [Fact]
    public async Task Fails_a_connect_by_the_first_end_to_come_its_participant_s_stop_and_what_its_server_answered_among_them_whatever_it_awaits()
    {
        BrokerEnd[] ends = [BrokerEnd.Cancel, BrokerEnd.CancelAsync, BrokerEnd.Dispose, BrokerEnd.Timeout];
        foreach (var wait in new[] { BrokerWait.Link, BrokerWait.Answer, BrokerWait.Opening })
        {
            foreach (var end in ends)
            {
                await PlayBrokerEnding(new BrokerEnding(wait, end) { Second = BrokerEnd.Stop });
                await PlayBrokerEnding(new BrokerEnding(wait, BrokerEnd.Stop) { Second = end });
            }
        }

        await PlayBrokerEnding(new BrokerEnding(BrokerWait.Opening, BrokerEnd.Cancel));
        await PlayBrokerEnding(new BrokerEnding(BrokerWait.Opening, BrokerEnd.CancelAsync));
        foreach (var end in ends.Append(BrokerEnd.Stop))
        {
            await PlayBrokerEnding(new BrokerEnding(BrokerWait.Answer, BrokerEnd.Refuse) { Second = end });
            foreach (var broker in new[] { BrokerEnd.NoSubscriber, BrokerEnd.BrokerRefusal })
            {
                await PlayBrokerEnding(new BrokerEnding(BrokerWait.Publication, broker) { Second = end });
                await PlayBrokerEnding(new BrokerEnding(BrokerWait.Publication, end) { Second = broker });
            }
            if (end != BrokerEnd.Timeout)
            {
                await PlayBrokerEnding(new BrokerEnding(BrokerWait.Opening, BrokerEnd.Reset) { Second = end });
                await PlayBrokerEnding(new BrokerEnding(BrokerWait.Opening, end) { Second = BrokerEnd.Reset });
            }
        }
    }

    private static async Task PlayBrokerEnding(BrokerEnding ending)
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker();
        var (peer, heard) = await PeerOf(broker);
        Action? atPing = null;
        var adapter = new CallingAdapter(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }))
        {
            AtPing = () => { atPing?.Invoke(); },
            HoldsStart = ending.Wait == BrokerWait.Link ? 0 : null,
            HoldsKinds = ending.Wait == BrokerWait.Publication ? new HashSet<byte> { BrokerParcelKinds.Open } : new HashSet<byte>(),
        };
        await using var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions { Clock = clock, Scheduler = scheduler });
        await using var client = participant.Client();
        using var giving = new CancellationTokenSource();
        var continuations = new HeldContinuations((BrokerPair.Patience, Cancelled));
        var made = new List<Task>();
        var ordered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var closes = new ConcurrentQueue<bool>();
        ulong opener = 0;

        client.Close += (clean, _) =>
        {
            closes.Enqueue(clean);
        };

        void Make(BrokerEnd? end)
        {
            switch (end)
            {
                case BrokerEnd.Cancel:
                    CancelSynchronously(giving);
                    break;
                case BrokerEnd.CancelAsync:
                    made.Add(giving.CancelAsync());
                    break;
                case BrokerEnd.Dispose:
                    made.Add(client.DisposeAsync().AsTask());
                    break;
                case BrokerEnd.Timeout:
                    made.Add(clock.Advance(TimeSpan.FromSeconds(1)));
                    break;
                case BrokerEnd.Stop:
                    made.Add(participant.Stop());
                    break;
                case BrokerEnd.Reset:
                    made.Add(peer.Publish(new BrokerPublication
                    {
                        Topic = Inbox,
                        Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Reset, Opener = opener, Acceptor = Half }),
                    }));
                    break;
                case BrokerEnd.NoSubscriber:
                    Assert.True(adapter.SettleParcel());
                    break;
                case BrokerEnd.BrokerRefusal:
                    Assert.True(adapter.SettleParcel(new IOException("the broker refused")));
                    break;
            }
        }

        void MakeBoth()
        {
            Make(ending.First);
            Make(ending.Second);
            ordered.TrySetResult();
        }

        if (ending.Wait != BrokerWait.Link)
        {
            await participant.Start();
        }

        var usesHeldContinuations = ending is { Wait: BrokerWait.Publication } or { First: BrokerEnd.Refuse } or { First: BrokerEnd.Reset };
        var options = new BrokerTransportClientConnectOptions
        {
            Server = "interop",
            Timeout = TimeSpan.FromSeconds(1),
            CancellationToken = giving.Token,
        };
        var connecting = usesHeldContinuations ? continuations.Begin(() =>
        {
            return client.Connect(options);
        }) : client.Connect(options);

        if (ending.Wait == BrokerWait.Link)
        {
            await BrokerPair.Until(() =>
            {
                return adapter.Holding == 1;
            }, "its link's start held");
            MakeBoth();
            Assert.True(adapter.Release());
        }
        else if (ending.Wait == BrokerWait.Publication)
        {
            await BrokerPair.Until(() =>
            {
                return !adapter.HeldKinds.IsEmpty;
            }, "its OPEN publication is held");
            MakeBoth();
        }
        else
        {
            opener = await OpenerOf(heard);
            if (ending.Wait == BrokerWait.Answer)
            {
                if (ending.First == BrokerEnd.Refuse)
                {
                    participant.Debug += (trace) =>
                    {
                        if (trace is { Direction: "rx", Kind: "REFUSE" })
                        {
                            scheduler.Post(() =>
                            {
                                Make(ending.Second);
                                ordered.TrySetResult();
                            });
                        }
                    };
                    await peer.Publish(new BrokerPublication
                    {
                        Topic = Inbox,
                        Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Refuse, Opener = opener, Sequence = 1, Status = 503 }),
                    });
                }
                else
                {
                    MakeBoth();
                }
            }
            else if (ending.First == BrokerEnd.Reset)
            {
                participant.Debug += (trace) =>
                {
                    if (trace is { Direction: "rx", Kind: "RESET" })
                    {
                        scheduler.Post(() =>
                        {
                            Make(ending.Second);
                            ordered.TrySetResult();
                        });
                    }
                };
                await broker.Turn(() =>
                {
                    _ = peer.Publish(new BrokerPublication { Topic = Inbox, Payload = AcceptOf(opener) });
                    Make(BrokerEnd.Reset);
                });
            }
            else
            {
                atPing = () =>
                {
                    scheduler.Post(() =>
                    {
                        if (SpinWait.SpinUntil(() =>
                        {
                            return scheduler.Queued > 0;
                        }, BrokerPair.Patience))
                        {
                            MakeBoth();
                        }
                        else
                        {
                            ordered.TrySetException(new InvalidOperationException("its opening turn was not queued"));
                        }
                    });
                };
                await peer.Publish(new BrokerPublication { Topic = Inbox, Payload = AcceptOf(opener) });
            }
        }

        await ordered.Task.WaitAsync(BrokerPair.Patience, Cancelled);
        if (usesHeldContinuations)
        {
            await continuations.Until(connecting);
        }

        var failure = await Record.ExceptionAsync(() =>
        {
            return connecting.WaitAsync(BrokerPair.Patience, Cancelled);
        });
        var first = ending.First is BrokerEnd.NoSubscriber or BrokerEnd.BrokerRefusal ? ending.Second : ending.First;

        switch (first)
        {
            case BrokerEnd.Cancel or BrokerEnd.CancelAsync:
                var cancelled = Assert.IsType<OperationCanceledException>(failure);
                Assert.Equal("the connect was cancelled", cancelled.Message);
                Assert.Equal(giving.Token, cancelled.CancellationToken);
                break;
            case BrokerEnd.Timeout:
                Assert.Equal("timed out after 1000ms", Assert.IsType<TimeoutException>(failure).Message);
                break;
            case BrokerEnd.Refuse:
                Assert.IsType<BrokerRefusedException>(Assert.IsType<ConnectException>(failure).InnerException);
                break;
            default:
                var refused = Assert.IsType<ConnectException>(failure);
                Assert.Null(refused.InnerException);
                Assert.Equal(first switch
                {
                    BrokerEnd.Stop => "the participant ada stopped as it connected",
                    BrokerEnd.Reset => "the server closed the connection as it opened",
                    _ => "the transport client was disposed as it connected",
                }, refused.Message);
                break;
        }

        Assert.Equal(ReadyState.Closed, client.ReadyState);
        await Task.WhenAll(made).WaitAsync(BrokerPair.Patience, Cancelled);
        await participant.Stop();
        await scheduler.WhenIdle();
        Assert.Empty(closes);
        await peer.Stop();
    }

    [Theory]
    [InlineData(true, "cancel")]
    [InlineData(false, "cancel")]
    [InlineData(true, "cancelAsync")]
    [InlineData(false, "cancelAsync")]
    [InlineData(true, "dispose")]
    [InlineData(false, "dispose")]
    public async Task Ends_a_reconnection_by_the_first_to_come_of_its_signal_and_its_participant_s_stop_the_stop_its_cause_only_where_it_came_first(bool isStopFirst, string otherEnd)
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var broker = new MemoryBroker(new MemoryBrokerOptions { Clock = clock });
        await using var serving = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var server = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        await using var ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Clock = clock });
        await using var client = ada.Client();

        await server.Start();
        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await server.Stop();
        await BrokerPair.Until(() =>
        {
            return client.ReadyState == ReadyState.Closed;
        }, "closed as its server stops");

        using var giving = new CancellationTokenSource();
        var (tapped, waiting) = Tapping(TimeSpan.FromSeconds(60));
        var reconnecting = client.Reconnect(waiting with { CancellationToken = giving.Token });
        await BrokerPair.Until(() =>
        {
            return tapped.Count == 1;
        }, "its wait told");

        Task End()
        {
            if (otherEnd == "dispose")
            {
                return client.DisposeAsync().AsTask();
            }
            if (otherEnd == "cancelAsync")
            {
                return giving.CancelAsync();
            }

            CancelSynchronously(giving);
            return Task.CompletedTask;
        }

        var first = isStopFirst ? ada.Stop() : End();
        var second = isStopFirst ? End() : ada.Stop();
        var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(BrokerPair.Patience, Cancelled);
        });

        Assert.Equal(TransportReconnection.Cancelled, cancelled.Message);
        if (isStopFirst)
        {
            Assert.IsType<IOException>(cancelled.InnerException);
            Assert.Equal("the participant ada stopped", cancelled.InnerException?.Message);
        }
        else if (otherEnd == "dispose")
        {
            Assert.DoesNotContain("the participant ada stopped", cancelled.ToString(), StringComparison.Ordinal);
        }
        else
        {
            Assert.Equal(giving.Token, cancelled.CancellationToken);
            Assert.DoesNotContain("the participant ada stopped", cancelled.ToString(), StringComparison.Ordinal);
        }
        await Task.WhenAll(first, second).WaitAsync(BrokerPair.Patience, Cancelled);
    }

    private static void CancelSynchronously(CancellationTokenSource source)
    {
        source.Cancel();
    }

    [Theory]
    [InlineData("cancel")]
    [InlineData("cancelAsync")]
    [InlineData("timeout")]
    public async Task Opens_a_connect_made_as_the_one_before_it_is_given_up_on_that_one_s_ACCEPT_waiting_its_turn(string end)
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var scheduler = new SerialScheduler();
        var broker = new MemoryBroker();
        var (peer, heard) = await PeerOf(broker);
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Clock = clock, Scheduler = scheduler });
        await using var client = participant.Client();
        using var giving = new CancellationTokenSource();
        using var busy = new ManualResetEventSlim();
        var closes = 0;
        client.Close += (_, _) =>
        {
            Interlocked.Increment(ref closes);
        };

        var options = new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromSeconds(1) };
        var first = client.Connect(options with { CancellationToken = giving.Token });
        var opener = await OpenerOf(heard);
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        scheduler.Post(() =>
        {
            held.TrySetResult();
            busy.Wait(BrokerPair.Patience, Cancelled);
        });

        Task second;
        var ending = Task.CompletedTask;
        try
        {
            await held.Task.WaitAsync(BrokerPair.Patience, Cancelled);
            await peer.Publish(new BrokerPublication { Topic = Inbox, Payload = AcceptOf(opener) });
            await BrokerPair.Until(() =>
            {
                return scheduler.Queued >= 1;
            }, "its ACCEPT queued");

            if (end == "timeout")
            {
                ending = clock.Advance(TimeSpan.FromSeconds(1));
                await Assert.ThrowsAsync<TimeoutException>(() =>
                {
                    return first.WaitAsync(BrokerPair.Patience, Cancelled);
                });
            }
            else
            {
                if (end == "cancelAsync")
                {
                    await giving.CancelAsync();
                }
                else
                {
                    CancelSynchronously(giving);
                }
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                {
                    return first.WaitAsync(BrokerPair.Patience, Cancelled);
                });
            }
            second = client.Connect(options);
        }
        finally
        {
            busy.Set();
        }

        await BrokerPair.Until(() =>
        {
            return heard.Count((parcel) =>
            {
                return parcel.Kind == BrokerParcelKinds.Open;
            }) == 2;
        }, "its second OPEN");
        var next = heard.Last((parcel) =>
        {
            return parcel.Kind == BrokerParcelKinds.Open;
        });
        var accepted = BrokerParcels.Read(AcceptOf(next.Opener)).Parcel;
        Assert.NotNull(accepted);
        await peer.Publish(new BrokerPublication
        {
            Topic = Inbox,
            Payload = BrokerParcels.Write(accepted with { Acceptor = accepted.Acceptor + 1 }),
        });

        await second.WaitAsync(BrokerPair.Patience, Cancelled);
        await ending;
        await scheduler.WhenIdle();
        Assert.Equal(ReadyState.Open, client.ReadyState);
        Assert.Equal(0, closes);
        var reset = Assert.Single(heard, (parcel) =>
        {
            return parcel.Kind == BrokerParcelKinds.Reset;
        });
        Assert.Equal(opener, reset.Opener);
    }

    // spec 15.15
    [Fact]
    public Task Fails_a_connect_by_the_first_of_its_ends_to_come_cancelled_disposed_or_timed_out()
    {
        return ClientContract.FailsByTheFirstOfItsEnds(new Benches());
    }

    // spec 15.15
    [Fact]
    public async Task A_dispose_disconnects_an_open_client_and_leaves_one_never_opened_closed()
    {
        await using var pair = await BrokerPair.Of();
        await using var connected = await pair.Connect();
        await using var never = pair.ClientParticipant.Client();
        var closes = new ConcurrentQueue<(bool, bool)>();

        connected.Close += (isClean, isQuick) =>
        {
            closes.Enqueue((isClean, isQuick));
        };
        never.Close += (isClean, isQuick) =>
        {
            closes.Enqueue((isClean, isQuick));
        };

        await connected.DisposeAsync().AsTask().WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Until(
            () =>
            {
                return pair.Closed.Count == 1;
            },
            "the server tells the connection closed");

        // * closed cleanly, told at each end
        Assert.Equal(ReadyState.Closed, connected.ReadyState);
        Assert.Equal([(true, false)], closes);
        Assert.True(Assert.Single(pair.Closed).IsClean);

        // never opened: dropped, nothing told
        await never.DisposeAsync().AsTask().WaitAsync(BrokerPair.Patience, Cancelled);
        await pair.Scheduler.WhenIdle();

        Assert.Equal((ReadyState.Closed, 1), (never.ReadyState, closes.Count));
    }

    // spec 15.15
    [Fact]
    public async Task Refuses_a_connect_or_a_reconnect_once_disposed_its_state_kept_no_reconnect_told()
    {
        await using var clocked = await Clocked.Of();
        var (ada, clock) = (clocked.Ada, clocked.Clock);
        var timed = new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromMilliseconds(100), CancellationToken = Cancelled };

        {
            await using var client = ada.Client();
            var reconnects = 0;

            ((IRouterClientTransport)client).Reconnect += () =>
            {
                Interlocked.Increment(ref reconnects);
            };
            await client.Connect(timed);
            await clocked.Opened(1);
            await client.DisposeAsync().AsTask().WaitAsync(BrokerPair.Patience, Cancelled);

            // * refused ahead of what else it would refuse: a timeout out of bounds, a name that is
            // no token
            foreach (var refused in new[] { timed with { Timeout = TimeSpan.Zero }, timed with { Server = "a.b" }, timed })
            {
                Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
                {
                    return client.Connect(refused);
                })).Message);
            }

            Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return client.Reconnect(new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.Zero), CancellationToken = Cancelled });
            })).Message);

            // past a reconnection's first attempt, made at once, its connect's timeout, and 1 s
            await clock.Advance(TimeSpan.FromMilliseconds(100 + 1_000 + 1));
            await ada.Scheduler.WhenIdle();

            Assert.Equal((0, 1, ReadyState.Closed), (Volatile.Read(ref reconnects), clocked.Connections, client.ReadyState));
        }

        // never connected: refused as disposed, not as never connected, closed still
        {
            await using var client = ada.Client();

            await client.DisposeAsync().AsTask().WaitAsync(BrokerPair.Patience, Cancelled);

            Assert.Equal("the transport client is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return client.Reconnect(new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.Zero), CancellationToken = Cancelled });
            })).Message);
            await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            {
                return client.Connect(timed);
            });
            Assert.Equal((ReadyState.Closed, 1), (client.ReadyState, clocked.Connections));
        }
    }

    // spec 15.15
    [Fact]
    public async Task A_dispose_cancels_a_reconnection_under_way_which_reopens_no_connection()
    {
        await using var clocked = await Clocked.Of();
        var (ada, clock) = (clocked.Ada, clocked.Clock);
        await using var client = ada.Client();
        var waits = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);

        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", Timeout = TimeSpan.FromMilliseconds(100), CancellationToken = Cancelled });
        await clocked.Opened(1);

        // its first attempt refused at once: its server stopped, nothing serving the name
        await clocked.Server.Stop();
        await BrokerPair.Until(
            () =>
            {
                return client.ReadyState == ReadyState.Closed;
            },
            "closed as its server stops");

        var reconnecting = client.Reconnect(new TransportClientReconnectOptions
        {
            Delay = new TransportClientReconnectDelay(TimeSpan.FromMilliseconds(50)),
            MaximumAttempts = 3,
            CancellationToken = Cancelled,
            Tap = (_, attempt) =>
            {
                waits.TrySetResult(attempt);
            },
        });

        // * the dispose between two attempts, once the wait has begun; then the server takes
        // connections again
        Assert.Equal(1, await waits.Task.WaitAsync(BrokerPair.Patience, Cancelled));
        await client.DisposeAsync().AsTask().WaitAsync(BrokerPair.Patience, Cancelled);
        await clocked.Server.Start();

        // past the attempts left, each its delay and its connect's timeout, and 1 s
        await clock.Advance(TimeSpan.FromMilliseconds(1_500));

        var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return reconnecting.WaitAsync(BrokerPair.Patience, Cancelled);
        });

        await ada.Scheduler.WhenIdle();
        Assert.Equal(TransportReconnection.Cancelled, cancelled.Message);
        Assert.Equal((1, ReadyState.Closed), (clocked.Connections, client.ReadyState));
    }

    // spec 15.15, 15.21: the second in the turn of the first, before any await, its CLOSE handing
    // its end over and waiting on nothing
    [Fact]
    public async Task A_later_dispose_settles_with_the_first_telling_no_second_close()
    {
        await using var clocked = await Clocked.Of();
        var (ada, clock) = (clocked.Ada, clocked.Clock);
        await using var client = ada.Client();
        var closes = new ConcurrentQueue<(bool, bool)>();

        client.Close += (isClean, isQuick) =>
        {
            closes.Enqueue((isClean, isQuick));
        };
        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });
        await clocked.Opened(1);

        var first = client.DisposeAsync().AsTask();
        var second = client.DisposeAsync().AsTask();

        // * the same outcome, the first's
        Assert.Same(first, second);
        await first.WaitAsync(BrokerPair.Patience, Cancelled);
        await BrokerPair.Until(
            () =>
            {
                return clocked.Closes == 1;
            },
            "the server tells the connection closed");

        await clock.Advance(TimeSpan.FromMilliseconds(1_001));
        await ada.Scheduler.WhenIdle();
        await clocked.Serving.Scheduler.WhenIdle();

        Assert.Equal([(true, false)], closes);
        Assert.Equal(1, clocked.Closes);

        // a third, after both, settles with them
        Assert.True(client.DisposeAsync().AsTask().IsCompletedSuccessfully);
        Assert.Equal(ReadyState.Closed, client.ReadyState);
    }

    // a server's transport serving interop, and a participant of its clients, ada, over one
    // in-memory broker, all on the test's clock: how many connections the server told opened and
    // closed
    private sealed class Clocked : IAsyncDisposable
    {
        private int _connections;
        private int _closes;

        private Clocked()
        {
            var broker = new MemoryBroker(new MemoryBrokerOptions { Clock = Clock });

            Serving = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }), new BrokerParticipantOptions { Clock = Clock });
            Server = Serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });
            Ada = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }), new BrokerParticipantOptions { Clock = Clock });
            Server.Connection += (_) =>
            {
                Interlocked.Increment(ref _connections);
            };
            Server.Close += (_, _) =>
            {
                Interlocked.Increment(ref _closes);
            };
        }

        public SteppingClock Clock { get; } = new(DateTimeOffset.UnixEpoch);

        public BrokerParticipant Serving { get; }

        public BrokerTransportServer Server { get; }

        public BrokerParticipant Ada { get; }

        public int Connections
        {
            get
            {
                return Volatile.Read(ref _connections);
            }
        }

        public int Closes
        {
            get
            {
                return Volatile.Read(ref _closes);
            }
        }

        public static async Task<Clocked> Of()
        {
            var clocked = new Clocked();

            await clocked.Server.Start();

            return clocked;
        }

        // waits until the server told `count` connections opened
        public Task Opened(int count)
        {
            return BrokerPair.Until(
                () =>
                {
                    return Connections == count;
                },
                "the server tells the connection open");
        }

        public async ValueTask DisposeAsync()
        {
            await Server.DisposeAsync();
            await Ada.DisposeAsync();
            await Serving.DisposeAsync();
        }
    }

    // the delays a reconnection told, each as it told it, and its options at a fixed delay
    private static (ConcurrentQueue<TimeSpan> Tapped, TransportClientReconnectOptions Options) Tapping(TimeSpan delay)
    {
        var tapped = new ConcurrentQueue<TimeSpan>();

        return (tapped, new TransportClientReconnectOptions
        {
            Delay = new TransportClientReconnectDelay(delay),
            Tap = (told, _) =>
            {
                tapped.Enqueue(told);
            },
        });
    }

    private static readonly TransportClientReconnectDelay Briefly = new TransportClientReconnectDelay(TimeSpan.FromMilliseconds(100));

    private static readonly IReadOnlyList<string> Inbox = ["bead", "i", "ada"];

    // the half of the test's own server
    private const ulong Half = 0xA1_00_00_00_00_00_00_01;

    // a server of the test's own, acceptor, serving interop: what it read, in its order
    private static async Task<(MemoryBrokerAdapter Peer, ConcurrentQueue<BrokerParcel> Heard)> PeerOf(MemoryBroker broker)
    {
        var peer = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "acceptor" });
        var heard = new ConcurrentQueue<BrokerParcel>();

        peer.Message += (message) =>
        {
            if (BrokerParcels.Read(message.Payload).Parcel is { } parcel)
            {
                heard.Enqueue(parcel);
            }

            message.Settle();
        };
        await peer.Start();
        await peer.Subscribe(["bead", "i", "acceptor"]);
        await peer.Subscribe(["bead", "s", "interop"]);

        return (peer, heard);
    }

    // the half of the connect whose OPEN the test's own server read first
    private static async Task<ulong> OpenerOf(ConcurrentQueue<BrokerParcel> heard)
    {
        await BrokerPair.Until(
            () =>
            {
                return !heard.IsEmpty;
            },
            "its OPEN reaches the name");

        return heard.First().Opener;
    }

    // the ACCEPT its server answers the OPEN of opener with, its own half Half
    private static byte[] AcceptOf(ulong opener)
    {
        return BrokerParcels.Write(new BrokerParcel
        {
            Kind = BrokerParcelKinds.Accept,
            Flags = BrokerParcelFlags.Secure,
            Opener = opener,
            Acceptor = Half,
            Sequence = 1,
            Id = "acceptor",
            Incarnation = 0,
            Bound = 65_536,
        });
    }
}
