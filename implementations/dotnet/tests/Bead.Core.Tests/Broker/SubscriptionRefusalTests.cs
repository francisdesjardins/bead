using System.Collections.Concurrent;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Tests;

/// <summary>What a participant does with a name its broker refused by its own word (spec 15.21).</summary>
public sealed class SubscriptionRefusalTests
{
    private const string Refused = "its broker refused the subscription to bead/s/admin: 0x87";

    private const string NotServed = $"the name admin is not served: {Refused}";

    // longer than a loss takes to be heard, so that what follows it is judged before the next link
    private static readonly TimeSpan ReconnectionDelay = TimeSpan.FromMilliseconds(500);

    // what a link lost too soon waits at the least before the next
    private static readonly TimeSpan Soonest = TimeSpan.FromSeconds(1);

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    [Fact]
    public async Task Asks_after_its_link_tells_up_the_names_of_each_start_that_links_its_participant_whichever_server_was_built_first_a_refusal_failing_its_own_start_alone_spec_15_21()
    {
        foreach (var isRefusedFirst in new[] { false, true })
        {
            await using var scripted = new Scripted(false);
            var first = scripted.Participant.Server(new BrokerTransportServerOptions { Names = [isRefusedFirst ? "admin" : "interop"] });
            var second = scripted.Participant.Server(new BrokerTransportServerOptions { Names = [isRefusedFirst ? "interop" : "admin"] });
            var started = (isRefusedFirst ? second : first).Start();
            var failing = (isRefusedFirst ? first : second).Start();
            var asked = await scripted.Taken(2);

            // * once up is told
            Assert.True(scripted.Participant.IsLinked);
            Assert.Equal(["link up"], scripted.Told);

            foreach (var one in asked)
            {
                if (one.Name == "admin")
                {
                    one.Refuse(new SubscriptionRefusal(Refused));
                }
                else
                {
                    one.Grant();
                }
            }

            await FailsRefused(failing);
            await started.WaitAsync(BrokerPair.Patience, Cancelled);

            var next = scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["echo"] }).Start();

            await scripted.Answers(["echo"]);
            await next.WaitAsync(BrokerPair.Patience, Cancelled);
            Assert.True(scripted.Participant.IsLinked);
            Assert.Equal(["echo", "interop"], scripted.Participant.Names.Order(StringComparer.Ordinal));
            Assert.Equal(["link up"], scripted.Told);
        }
    }

    [Fact]
    public async Task Settles_a_start_that_links_its_participant_through_a_loss_heard_as_its_names_are_asked_asks_them_before_its_next_up_and_reports_one_refused_there_spec_15_21()
    {
        await using var scripted = new Scripted(false);
        var server = scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["interop", "admin"] });
        var reported = ReportedOf(server);
        var starting = server.Start();

        await scripted.Taken(2);
        scripted.Inner.Lose();
        await starting.WaitAsync(BrokerPair.Patience, Cancelled);
        await scripted.Answers(["interop", "admin"], new SubscriptionRefusal(Refused));
        await Until(() =>
        {
            return scripted.Participant.IsLinked && scripted.Told.Count == 4;
        });
        Assert.Equal(["interop"], scripted.Participant.Names);
        Assert.Equal([NotServed], reported);
        Assert.Equal(["link up", "link down", $"report {NotServed}", "link up"], scripted.Told);
    }

    [Fact]
    public async Task Fails_a_start_whose_name_its_broker_refused_before_its_link_was_lost_told_in_one_turn_or_apart_and_asks_that_name_at_no_later_link_spec_15_21()
    {
        foreach (var isApart in new[] { false, true })
        {
            foreach (var isRefusedFirst in new[] { false, true })
            {
                await using var scripted = new Scripted(false);
                var permitted = scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
                var refused = scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["admin"] });
                var reported = new[] { ReportedOf(permitted), ReportedOf(refused) };

                // ! both begun from one turn, so that their names are asked in this order
                var (started, failing) = await scripted.Participant.Scheduler.Run(() =>
                {
                    if (isRefusedFirst)
                    {
                        var first = refused.Start();

                        return Task.FromResult((permitted.Start(), first));
                    }

                    return Task.FromResult((permitted.Start(), refused.Start()));
                });

                var admin = (await scripted.Asked(isRefusedFirst ? ["admin", "interop"] : ["interop", "admin"])).Single((one) =>
                {
                    return one.Name == "admin";
                });

                // ! in one turn: the refusal set before the loss is told, whichever is read first
                if (isApart)
                {
                    admin.Refuse(new SubscriptionRefusal(Refused));
                    await FailsRefused(failing);
                    scripted.Inner.Lose();
                }
                else
                {
                    await scripted.Participant.Scheduler.Run(() =>
                    {
                        admin.Refuse(new SubscriptionRefusal(Refused));
                        scripted.Inner.Lose();

                        return Task.CompletedTask;
                    });
                }

                await FailsRefused(failing);
                await started.WaitAsync(BrokerPair.Patience, Cancelled);
                await scripted.Answers(["interop"]);
                await Until(() =>
                {
                    return scripted.Participant.IsLinked;
                });
                Assert.Equal(["interop"], scripted.Participant.Names);
                Assert.All(reported, Assert.Empty);
            }
        }
    }

    [Fact]
    public async Task Settles_a_start_whose_link_was_lost_before_its_broker_refused_its_name_that_late_refusal_telling_nothing_spec_15_21()
    {
        await using var scripted = new Scripted(false);
        var server = scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["admin"] });
        var reported = ReportedOf(server);
        var starting = server.Start();
        var late = (await scripted.Asked(["admin"]))[0];

        scripted.Inner.Lose();
        await starting.WaitAsync(BrokerPair.Patience, Cancelled);
        late.Refuse(new SubscriptionRefusal(Refused));
        await scripted.Answers(["admin"]);
        await Until(() =>
        {
            return scripted.Participant.IsLinked;
        });
        Assert.Equal(["admin"], scripted.Participant.Names);
        Assert.Empty(reported);
    }

    [Fact]
    public async Task Asks_again_at_its_next_link_a_name_its_broker_refused_a_started_server_though_that_refusal_ended_its_link_and_serves_it_once_granted_spec_15_21()
    {
        var clock = new FakeTimeProvider();
        await using var scripted = new Scripted(false, clock);
        var server = scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["interop", "admin"] });
        var reported = ReportedOf(server);
        var starting = server.Start();

        await scripted.Answers(["interop", "admin"]);
        await starting.WaitAsync(BrokerPair.Patience, Cancelled);
        scripted.Inner.Lose();
        await scripted.Answers(["interop", "admin"], new SubscriptionRefusal(Refused));
        await Until(() =>
        {
            return scripted.Participant.IsLinked;
        });
        scripted.Inner.Lose();
        await Until(() =>
        {
            return scripted.Waits.Count == 1;
        });
        clock.Advance(Soonest);
        await scripted.Answers(["interop", "admin"]);
        await Until(() =>
        {
            return scripted.Participant.IsLinked;
        });
        Assert.Equal(["admin", "interop"], scripted.Participant.Names.Order(StringComparer.Ordinal));
        Assert.Equal([NotServed], reported);
        Assert.Equal(["link up", "link down", $"report {NotServed}", "link up", "link down", "link up"], scripted.Told);
    }

    [Fact]
    public async Task Waits_before_it_links_again_after_a_link_its_reconnection_brought_was_lost_within_a_second_of_its_up_a_second_or_its_fixed_delay_where_longer_and_begins_its_attempts_and_their_delays_anew_spec_15_21()
    {
        foreach (var (delay, due) in new[]
        {
            (new TransportClientReconnectDelay(TimeSpan.Zero), 1_000),
            (new TransportClientReconnectDelay(TimeSpan.FromSeconds(5)), 5_000),
            (new TransportClientReconnectDelay((_, _) =>
            {
                return TimeSpan.Zero;
            }), 1_000),
        })
        {
            await using var cut = new Flapping(new TransportClientReconnectOptions { Delay = delay, MaximumAttempts = 1 });

            await cut.Started();
            cut.Inner.Lose();
            await cut.Linked();

            // * more often than its attempts
            for (var count = 1; count <= 3; count += 1)
            {
                cut.Clock.Advance(TimeSpan.FromMilliseconds(999));
                await cut.LinksAfter(due);
            }

            Assert.Equal([(due, 0), (due, 0), (due, 0)], cut.Waits);
            Assert.Empty(cut.Reported);
        }

        // * its resolver not asked, then heard from its first attempt, with no delay before it
        await using var flapping = new Flapping(new TransportClientReconnectOptions
        {
            Delay = new TransportClientReconnectDelay((previous, _) =>
            {
                return previous is { } last ? last * 2 : TimeSpan.FromSeconds(1);
            }),
            MaximumAttempts = 3,
        });

        await flapping.Started();
        flapping.Refusals = 2;
        flapping.Inner.Lose();
        await flapping.Waited([1_000, 2_000]);
        await flapping.Linked();
        flapping.IsAway = true;
        flapping.Inner.Lose();
        await flapping.Waited([1_000, 1_000, 2_000]);
        await Until(() =>
        {
            return !flapping.Reported.IsEmpty;
        });
        Assert.Equal(["the link of server went down, and 3 attempts did not bring it back"], flapping.Reported);
        Assert.Equal([(1_000, 1), (2_000, 2), (1_000, 0), (1_000, 1), (2_000, 2)], flapping.Waits);
    }

    [Fact]
    public async Task Links_again_at_once_after_a_link_that_lasted_a_second_however_long_the_delay_waited_before_it_spec_15_21()
    {
        await using var flapping = new Flapping(new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.FromMinutes(10)) });

        await flapping.Started();
        flapping.Refusals = 1;
        flapping.Inner.Lose();
        await flapping.Waited([600_000]);
        await flapping.Linked();

        foreach (var lasted in new[] { 1_000, 540_000 })
        {
            flapping.Clock.Advance(TimeSpan.FromMilliseconds(lasted));
            flapping.Inner.Lose();
            await flapping.Linked();
        }

        Assert.Equal([(600_000, 1)], flapping.Waits);
    }

    [Fact]
    public async Task Asks_its_delay_function_for_no_attempt_that_brought_a_link_lost_at_once_or_a_day_later_whatever_its_maximumAttempts_spec_15_21()
    {
        // * a table of the waits its attempts can ask for, three where nothing bounds them
        foreach (var maximumAttempts in new int?[] { 1, 4, null })
        {
            var longest = maximumAttempts - 1 ?? 3;
            var asked = new ConcurrentQueue<int>();
            await using var flapping = new Flapping(new TransportClientReconnectOptions
            {
                Delay = new TransportClientReconnectDelay((_, attempt) =>
                {
                    asked.Enqueue(attempt);

                    return attempt <= longest ? TimeSpan.FromMilliseconds(500) : Timeout.InfiniteTimeSpan;
                }),
                MaximumAttempts = maximumAttempts,
            });

            await flapping.Started();

            foreach (var (lasted, due) in new (int, int[])[] { (0, []), (300, [1_000]), (86_400_000, []) })
            {
                flapping.Clock.Advance(TimeSpan.FromMilliseconds(lasted));
                flapping.Refusals = longest;
                flapping.Inner.Lose();
                await flapping.Waited([.. due, .. Enumerable.Repeat(500, longest)]);
                await flapping.Linked();
            }

            var attempts = Enumerable.Range(1, longest).ToArray();

            Assert.Equal([.. attempts, .. attempts, .. attempts], asked);
            Assert.Empty(flapping.Reported);
        }
    }

    [Fact]
    public async Task Counts_no_attempt_whose_link_was_lost_before_its_up_waiting_as_behind_one_lost_at_once_and_counts_one_whose_inbox_its_broker_refused_spec_15_21()
    {
        await using var flapping = new Flapping(new TransportClientReconnectOptions
        {
            Delay = new TransportClientReconnectDelay(TimeSpan.Zero),
            MaximumAttempts = 2,
        });

        await flapping.Started();
        flapping.Cuts = 3;
        flapping.Inner.Lose();
        await flapping.Waited([1_000, 1_000, 1_000]);
        await flapping.Linked();
        flapping.Clock.Advance(TimeSpan.FromSeconds(1));
        flapping.IsInboxRefused = true;
        flapping.Inner.Lose();
        await Until(() =>
        {
            return !flapping.Reported.IsEmpty;
        });
        Assert.Equal(["the link of server went down, and 2 attempts did not bring it back"], flapping.Reported);
        Assert.Equal([(1_000, 0), (1_000, 0), (1_000, 0), (0, 1)], flapping.Waits);
    }

    [Fact]
    public async Task Serves_at_its_next_link_the_name_of_a_start_under_way_as_its_broker_refused_another_server_its_name_and_ended_the_link_spec_15_21()
    {
        await using var scripted = new Scripted(false);
        var permitted = scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var refused = scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["admin"] });

        // ! both begun from one turn, so that their names are asked in this order
        var (started, failing) = await scripted.Participant.Scheduler.Run(() =>
        {
            return Task.FromResult((permitted.Start(), refused.Start()));
        });

        var asked = await scripted.Asked(["interop", "admin"]);

        asked[1].Refuse(new SubscriptionRefusal(Refused));
        await FailsRefused(failing);
        scripted.Inner.Lose();
        await started.WaitAsync(BrokerPair.Patience, Cancelled);
        await scripted.Answers(["interop"]);
        await Until(() =>
        {
            return scripted.Participant.Names.Contains("interop") && scripted.Participant.IsLinked;
        });
        Assert.Equal((0, true), (scripted.Count, scripted.Participant.IsLinked));
    }

    [Fact]
    public async Task Reports_by_its_server_alone_and_traces_a_name_refused_as_its_group_returns_under_maximumConnections_spec_15_21()
    {
        await using var scripted = new Scripted(true);
        var server = scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["interop", "admin"], IsInGroup = true, MaximumConnections = 1 });
        var reported = ReportedOf(server);
        var byParticipant = new ConcurrentQueue<Exception>();
        await using var clients = new BrokerParticipant(scripted.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }));
        var starting = server.Start();

        scripted.Participant.Error += byParticipant.Enqueue;
        await scripted.Answers(["interop", "admin"]);
        await starting.WaitAsync(BrokerPair.Patience, Cancelled);

        await using var client = clients.Client();

        await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = Cancelled });

        // * its names let go as it is full
        await Until(() =>
        {
            return scripted.Participant.Names.Count == 0;
        });

        var from = scripted.Told.Count;

        await client.CloseConnection();
        await scripted.Answers(["interop", "admin"], new SubscriptionRefusal(Refused));
        await Until(() =>
        {
            return scripted.Participant.Names.Count == 1 && reported.Count == 1;
        });
        Assert.Equal([NotServed], reported);
        Assert.Empty(byParticipant);
        Assert.Equal([$"report {NotServed}"], scripted.Told.Skip(from));
    }

    [Fact]
    public async Task Resets_each_peer_its_last_stop_could_not_close_once_the_name_it_had_opened_to_is_held_its_server_started_again_or_built_again_spec_15_21()
    {
        foreach (var isBuiltAgain in new[] { false, true })
        {
            await using var scripted = new Scripted(false);
            var (server, peer, heard) = await Unclosed(scripted);

            await (isBuiltAgain ? server.DisposeAsync().AsTask() : server.Stop()).WaitAsync(BrokerPair.Patience, Cancelled);

            var next = (isBuiltAgain ? scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["interop"] }) : server).Start();

            await Until(() =>
            {
                return scripted.Participant.IsLinked && scripted.Count == 1;
            });
            await HeardLast(peer);
            Assert.Equal([BrokerParcelKinds.Accept], heard);
            await scripted.Answers(["interop"]);
            await next.WaitAsync(BrokerPair.Patience, Cancelled);
            await Until(() =>
            {
                return heard.Count == 2;
            });
            Assert.Equal([BrokerParcelKinds.Accept, BrokerParcelKinds.Reset], heard);
            await peer.Stop();
        }
    }

    [Fact]
    public async Task Keeps_for_its_next_link_each_RESET_its_broker_did_not_take_as_it_stopped_again_sent_once_there_spec_15_21()
    {
        await using var scripted = new Scripted(false);
        var (server, peer, heard) = await Unclosed(scripted);

        await server.Stop().WaitAsync(BrokerPair.Patience, Cancelled);

        var next = server.Start();

        await Until(() =>
        {
            return scripted.Participant.IsLinked && scripted.Count == 1;
        });
        await scripted.Taken(1);
        scripted.Refusing.Add(BrokerParcelKinds.Reset);
        await scripted.Participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
        scripted.Refusing.Clear();
        await next.WaitAsync(BrokerPair.Patience, Cancelled);
        await HeardLast(peer);
        Assert.Equal([BrokerParcelKinds.Accept], heard);
        await server.Stop().WaitAsync(BrokerPair.Patience, Cancelled);

        // * its next link, then the link after
        for (var link = 0; link < 2; link += 1)
        {
            await scripted.Participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
            await HeardLast(peer);
            Assert.Equal([BrokerParcelKinds.Accept, BrokerParcelKinds.Reset], heard);
            await scripted.Participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
        }

        await peer.Stop();
    }

    [Fact]
    public async Task Resets_each_peer_its_last_stop_could_not_close_as_its_link_tells_up_whatever_another_server_that_starts_awaits_spec_15_21()
    {
        await using var scripted = new Scripted(false);
        var (_, peer, heard) = await Unclosed(scripted);
        var other = scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["slow"] }).Start();

        await scripted.Answers(["interop"]);
        await Until(() =>
        {
            return scripted.Count == 1 && heard.Count == 2;
        });
        Assert.Equal([BrokerParcelKinds.Accept, BrokerParcelKinds.Reset], heard);
        await scripted.Answers(["slow"]);
        await other.WaitAsync(BrokerPair.Patience, Cancelled);
        await peer.Stop();
    }

    [Fact]
    public async Task Resets_each_peer_its_last_stop_could_not_close_before_its_link_ends_stopped_or_disposed_as_their_server_starts_spec_15_21()
    {
        foreach (var isDisposed in new[] { false, true })
        {
            await using var scripted = new Scripted(false);
            var (server, peer, heard) = await Unclosed(scripted);

            await server.Stop().WaitAsync(BrokerPair.Patience, Cancelled);

            var next = server.Start();

            await Until(() =>
            {
                return scripted.Participant.IsLinked && scripted.Count == 1;
            });
            await (isDisposed ? scripted.Participant.DisposeAsync().AsTask() : scripted.Participant.Stop()).WaitAsync(BrokerPair.Patience, Cancelled);
            await next.WaitAsync(BrokerPair.Patience, Cancelled);
            await Until(() =>
            {
                return heard.Count == 2;
            });
            Assert.Equal([BrokerParcelKinds.Accept, BrokerParcelKinds.Reset], heard);
            await peer.Stop();
        }
    }

    private static async Task FailsRefused(Task start)
    {
        Assert.Equal(Refused, (await Assert.ThrowsAnyAsync<IOException>(() =>
        {
            return start.WaitAsync(BrokerPair.Patience, Cancelled);
        })).Message);
    }

    // a peer that holds a connection its server's participant, stopped since, could not close
    private static async Task<(BrokerTransportServer Server, MemoryBrokerAdapter Peer, ConcurrentQueue<byte> Heard)> Unclosed(Scripted scripted)
    {
        var server = scripted.Participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var peer = scripted.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" });
        var heard = new ConcurrentQueue<byte>();
        var starting = server.Start();

        await scripted.Answers(["interop"]);
        await starting.WaitAsync(BrokerPair.Patience, Cancelled);
        peer.Message += (message) =>
        {
            if (BrokerParcels.Read(message.Payload).Parcel is { } parcel)
            {
                heard.Enqueue(parcel.Kind);
            }

            message.Settle();
        };
        await peer.Start();
        await peer.Subscribe(["bead", "i", "peer"]);
        await peer.Publish(new BrokerPublication
        {
            Topic = ["bead", "s", "interop"],
            Payload = BrokerParcels.Write(new BrokerParcel { Kind = BrokerParcelKinds.Open, Opener = 1, Sequence = 1, Id = "peer", Incarnation = 0, Bound = 65_536 }),
        });
        await Until(() =>
        {
            return heard.Count == 1;
        });
        scripted.Refusing.Add(BrokerParcelKinds.Close);
        await scripted.Participant.Stop().WaitAsync(BrokerPair.Patience, Cancelled);
        scripted.Refusing.Clear();

        return (server, peer, heard);
    }

    // settles once `peer` heard what was published to it before this call: its own last, told in order
    private static async Task HeardLast(MemoryBrokerAdapter peer)
    {
        var last = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        peer.Message += (message) =>
        {
            if (message.Payload.Length == 1)
            {
                last.TrySetResult();
            }
        };
        await peer.Publish(new BrokerPublication { Topic = ["bead", "i", "peer"], Payload = new byte[1] });
        await last.Task.WaitAsync(BrokerPair.Patience, Cancelled);
    }

    private static Task Until(Func<bool> isDone)
    {
        return BrokerPair.Until(isDone, "what the test awaits");
    }

    private static ConcurrentQueue<string> ReportedOf(BrokerTransportServer server)
    {
        var reported = new ConcurrentQueue<string>();

        server.Error += (reason, _) =>
        {
            reported.Enqueue(reason.Message);
        };

        return reported;
    }

    // a participant over the in-memory broker on a test clock, each wait its reconnection took kept: its
    // broker takes no link while away, nor the next it is to refuse; it ends the next links it is to cut
    // before their up, and each at its inbox while it refuses it
    private sealed class Flapping : IAsyncDisposable
    {
        private readonly BrokerParticipant _participant;

        private int _ups;

        private int _seen;

        private int _refusals;

        private int _cuts;

        private int _passed;

        private volatile bool _isAway;

        private volatile bool _isInboxRefused;

        public Flapping(TransportClientReconnectOptions reconnect)
        {
            Inner = new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "server" });

            var adapter = new CallingAdapter(Inner)
            {
                AtStart = () =>
                {
                    return _isAway || Interlocked.Decrement(ref _refusals) >= 0
                        ? Task.FromException(new IOException("its broker is away"))
                        : Task.CompletedTask;
                },
                AtSubscribe = (_) =>
                {
                    return _isInboxRefused || Interlocked.Decrement(ref _cuts) >= 0 ? Cut : null;
                },
            };

            _participant = new BrokerParticipant(adapter, new BrokerParticipantOptions
            {
                Clock = Clock,
                Heartbeat = Timeout.InfiniteTimeSpan,
                Reconnect = reconnect with
                {
                    Tap = (delay, attempt) =>
                    {
                        Waits.Enqueue((delay.TotalMilliseconds, attempt));
                    },
                },
            });
            _participant.Error += (reason) =>
            {
                Reported.Enqueue(reason.Message);
            };
            _participant.Debug += (debugEvent) =>
            {
                if (debugEvent.Event == "link" && debugEvent.State == "up")
                {
                    Interlocked.Increment(ref _ups);
                }
            };
        }

        public FakeTimeProvider Clock { get; } = new();

        public MemoryBrokerAdapter Inner { get; }

        public ConcurrentQueue<(double Delay, int Attempt)> Waits { get; } = new();

        public ConcurrentQueue<string> Reported { get; } = new();

        public bool IsAway
        {
            set
            {
                _isAway = value;
            }
        }

        public int Refusals
        {
            set
            {
                Volatile.Write(ref _refusals, value);
            }
        }

        public int Cuts
        {
            set
            {
                Volatile.Write(ref _cuts, value);
            }
        }

        public bool IsInboxRefused
        {
            set
            {
                _isInboxRefused = value;
            }
        }

        // its link lost as its inbox is asked, refused first where it is, that loss told before what it fails
        private Task Cut()
        {
            var refusal = _isInboxRefused ? new SubscriptionRefusal(Refused) : null;

            Inner.Lost(new BrokerDown());

            return Task.FromException(refusal ?? new IOException("its link was lost"));
        }

        public async Task Started()
        {
            await _participant.Start().WaitAsync(BrokerPair.Patience, Cancelled);
            _seen = 1;
        }

        // settles once another link than those it told already is up
        public async Task Linked()
        {
            await SubscriptionRefusalTests.Until(() =>
            {
                return Volatile.Read(ref _ups) > _seen && _participant.IsLinked;
            });
            _seen = Volatile.Read(ref _ups);
        }

        // loses its link, which comes back once `delay` milliseconds were waited, never a millisecond sooner
        public async Task LinksAfter(int delay)
        {
            var count = Waits.Count;

            Inner.Lose();
            await SubscriptionRefusalTests.Until(() =>
            {
                return Waits.Count > count;
            });
            Clock.Advance(TimeSpan.FromMilliseconds(delay - 1));
            await BrokerPair.Drained(_participant.Scheduler);
            Assert.False(_participant.IsLinked);
            Clock.Advance(TimeSpan.FromMilliseconds(1));
            await Linked();
        }

        // lets pass each of the waits its reconnection takes from now on, none a millisecond sooner
        public async Task Waited(int[] due)
        {
            foreach (var delay in due)
            {
                await SubscriptionRefusalTests.Until(() =>
                {
                    return Waits.Count > _passed;
                });
                _passed += 1;
                Clock.Advance(TimeSpan.FromMilliseconds(delay - 1));
                await BrokerPair.Drained(_participant.Scheduler);
                Assert.False(_participant.IsLinked);
                Clock.Advance(TimeSpan.FromMilliseconds(1));
            }
        }

        public async ValueTask DisposeAsync()
        {
            await _participant.DisposeAsync();
        }
    }

    // a name asked, held until the test answers it, whatever its link became
    private sealed record Ask
    {
        public required string Name { get; init; }

        public required Action Grant { get; init; }

        public required Action<Exception> Refuse { get; init; }
    }

    // a server's participant over the in-memory broker, each subscription of a name its test's to answer
    private sealed class Scripted : IAsyncDisposable
    {
        private readonly ConcurrentQueue<Ask> _asked = new();

        public Scripted(bool isInGroup, TimeProvider? clock = null)
        {
            Inner = Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" });
            Participant = new BrokerParticipant(
                new CallingAdapter(Inner)
                {
                    RefusesKinds = Refusing,
                    AtSubscribe = (topic) =>
                    {
                        if (topic is not [_, "s", var name])
                        {
                            return null;
                        }

                        return () =>
                        {
                            return Held((name, topic), isInGroup);
                        };
                    },
                },
                new BrokerParticipantOptions
                {
                    Clock = clock,
                    Heartbeat = Timeout.InfiniteTimeSpan,
                    Reconnect = new TransportClientReconnectOptions
                    {
                        Delay = new TransportClientReconnectDelay(ReconnectionDelay),
                        Tap = (delay, _) =>
                        {
                            Waits.Enqueue(delay);
                        },
                    },
                });
            Participant.Debug += (debugEvent) =>
            {
                if (debugEvent.Event == "link")
                {
                    Told.Enqueue($"link {debugEvent.State}");
                }
                else if (debugEvent.Event == "report")
                {
                    Told.Enqueue($"report {debugEvent.Report}");
                }
            };
        }

        public MemoryBroker Broker { get; } = new();

        public MemoryBrokerAdapter Inner { get; }

        public BrokerParticipant Participant { get; }

        public HashSet<byte> Refusing { get; } = [];

        public ConcurrentQueue<string> Told { get; } = new();

        public ConcurrentQueue<TimeSpan> Waits { get; } = new();

        public int Count
        {
            get
            {
                return _asked.Count;
            }
        }

        public async Task<IReadOnlyList<Ask>> Asked(string[] names)
        {
            var asked = await Taken(names.Length);

            Assert.Equal(names, asked.Select((one) =>
            {
                return one.Name;
            }));

            return asked;
        }

        // what is asked, once at least `count` are
        public async Task<IReadOnlyList<Ask>> Taken(int count)
        {
            await SubscriptionRefusalTests.Until(() =>
            {
                return _asked.Count >= count;
            });

            var asked = new List<Ask>();

            while (_asked.TryDequeue(out var one))
            {
                asked.Add(one);
            }

            return asked;
        }

        // grants or refuses each of `names`, once those alone are asked
        public async Task Answers(string[] names, Exception? refusal = null)
        {
            foreach (var one in await Asked(names))
            {
                if (one.Name == "admin" && refusal is not null)
                {
                    one.Refuse(refusal);
                }
                else
                {
                    one.Grant();
                }
            }
        }

        public async ValueTask DisposeAsync()
        {
            await Participant.DisposeAsync();
        }

        private async Task Held((string Name, IReadOnlyList<string> Topic) asked, bool isInGroup)
        {
            var answer = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            _asked.Enqueue(new Ask { Name = asked.Name, Grant = answer.SetResult, Refuse = answer.SetException });
            await answer.Task;
            await Inner.Subscribe(asked.Topic, new BrokerSubscription { Group = isInGroup ? asked.Name : null });
        }
    }
}
