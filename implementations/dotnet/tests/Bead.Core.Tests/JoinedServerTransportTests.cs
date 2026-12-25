using System.Text.Json;
using Bead.Interop;

namespace Bead.Tests;

/// <summary>
/// <see cref="JoinedServerTransport"/> (spec 15.14): one server transport over an in-memory one
/// and a WebSocket-typed one of the tests' own, each handle its transport's, each flag, send and
/// close asked of it, their stops and gauges taken together, and one server serving both. The
/// TypeScript side's <c>joined-transport-server.test.ts</c> holds the same sentences.
/// </summary>
public sealed class JoinedServerTransportTests
{
    // constants

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private static readonly string[] ReadNames = ["first", "second"];
    private static readonly string[] TypeReads = ["first type", "second type"];
    private static readonly string[] AllReads = ["first type", "second type", "first clock", "second clock"];

    // the one connection of the WebSocket-typed transport
    private const string Socket = "type=WS;ip=127.0.0.1;port=50001;ordinal=1";

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    // a JSON value, as the interop's generated client takes it
    private static JsonElement JsonOf<T>(T value)
    {
        return JsonSerializer.SerializeToElement(value);
    }

    // definition

    [Fact]
    public void Reads_each_type_once_in_order_then_each_clock_once_and_lets_a_read_throw()
    {
        foreach (var failure in new string?[] { null, "type", "clock" })
        {
            var reads = new List<string>();
            var reason = new InvalidOperationException($"{failure ?? "no"} read");
            var transports = ReadNames.Select((name) =>
            {
                return new PairedTransport(new SerialScheduler())
                {
                    ReadType = () =>
                    {
                        reads.Add($"{name} type");
                        if (name == "second" && failure == "type")
                        {
                            throw reason;
                        }

                        return name;
                    },
                    ReadClock = () =>
                    {
                        reads.Add($"{name} clock");
                        if (name == "second" && failure == "clock")
                        {
                            throw reason;
                        }

                        return TimeProvider.System;
                    },
                };
            }).ToArray();

            if (failure is null)
            {
                _ = new JoinedServerTransport(transports);
            }
            else
            {
                Assert.Same(reason, Assert.Throws<InvalidOperationException>(() =>
                {
                    return new JoinedServerTransport(transports);
                }));
            }

            Assert.Equal(failure == "type" ? TypeReads : AllReads, reads);
        }
    }

    [Fact]
    public async Task Hands_on_each_transport_s_events_with_the_handle_it_drew()
    {
        var scheduler = new SerialScheduler();
        await using var memory = new MemoryTransportServer(new MemoryTransportServerOptions { Scheduler = scheduler });
        var paired = new PairedTransport(scheduler);
        await using var joined = new JoinedServerTransport([memory, paired]);
        await using var client = new MemoryTransportClient(new MemoryTransportClientOptions { Scheduler = scheduler });
        var told = new List<string>();
        var refusal = new TransportServerRefusal { Address = "203.0.113.7", Authority = "example.com", Port = 50_002, Reason = "host-refused", Status = 403 };

        joined.Connection += (connectionHandle) =>
        {
            told.Add($"connection {connectionHandle}");
        };

        // * a listener that throws is reported with its connection, and the next is told all the same
        joined.Connection += (connectionHandle) =>
        {
            throw new InvalidOperationException($"a listener of {connectionHandle} throws");
        };
        joined.Connection += (connectionHandle) =>
        {
            told.Add($"after {connectionHandle}");
        };
        joined.Message += (message, connectionHandle) =>
        {
            told.Add($"message {message.Bytes.Span[0]} {connectionHandle}");
        };

        // and one that throws on the first message alone, reported with its connection
        var isThrown = false;

        joined.Message += (_, _) =>
        {
            if (!isThrown)
            {
                isThrown = true;

                throw new InvalidOperationException("a message listener that throws");
            }
        };
        joined.Listen += (isHeld, connectionHandle) =>
        {
            told.Add($"listen {isHeld} {connectionHandle}");
        };

        // * a refusal is told whole, every field as its transport gave it
        TransportServerRefusal? forwarded = null;

        joined.Refusal += (refused) =>
        {
            forwarded = refused;
            told.Add($"refusal {refused.Reason}");
        };
        joined.Close += (isClean, connectionHandle) =>
        {
            told.Add($"close {isClean} {connectionHandle}");
        };
        joined.Error += (reason, connectionHandle) =>
        {
            told.Add($"error {reason.Message} {connectionHandle}");
        };

        await memory.Start();
        await client.Connect(new MemoryTransportClientConnectOptions { Server = memory, CancellationToken = Cancelled });

        var drawn = Assert.Single(memory.ConnectionHandles);

        await client.Send(new TransportMessage(new byte[] { 1 }, false));
        await client.CloseConnection();
        await scheduler.WhenIdle().WaitAsync(Patience, Cancelled);
        paired.Open();
        paired.Deliver(new TransportMessage(new byte[] { 2 }, false));
        paired.Told(true);
        paired.Refuse(refusal);
        paired.Fail(new IOException("a socket broke"));
        paired.Closed();

        Assert.Equal(
            [
                $"connection {drawn}",
                $"error a listener of {drawn} throws {drawn}",
                $"after {drawn}",
                $"message 1 {drawn}",
                $"error a message listener that throws {drawn}",
                $"close True {drawn}",
                $"connection {Socket}",
                $"error a listener of {Socket} throws {Socket}",
                $"after {Socket}",
                $"message 2 {Socket}",
                $"listen True {Socket}",
                "refusal host-refused",
                $"error a socket broke {Socket}",
                $"close False {Socket}",
            ],
            told);
        Assert.Equal(refusal, forwarded);
    }

    [Fact]
    public async Task Asks_each_connection_s_flags_of_the_transport_that_drew_it_and_sends_and_closes_through_it()
    {
        var scheduler = new SerialScheduler();
        await using var memory = new MemoryTransportServer(new MemoryTransportServerOptions { Scheduler = scheduler });
        var paired = new PairedTransport(scheduler) { IsSecured = false, IsCarrying = true, IsBothWays = false };

        // a transport that says nothing of a flag: none carried, none secure, two-way
        var silent = new SilentTransport();
        await using var joined = new JoinedServerTransport([memory, paired, silent]);
        await using var client = new MemoryTransportClient(new MemoryTransportClientOptions { Scheduler = scheduler });
        var heard = new List<string>();

        client.Message += (message) =>
        {
            heard.Add(Convert.ToHexString(message.Bytes.Span));
        };
        await memory.Start();
        await client.Connect(new MemoryTransportClientConnectOptions { Server = memory, CancellationToken = Cancelled });
        paired.Open();

        var drawn = Assert.Single(memory.ConnectionHandles);

        Assert.Equal((true, false, true), (joined.IsSecure(drawn), joined.CarriesCredential(drawn), joined.IsTwoWay(drawn)));
        Assert.Equal((false, true, false), (joined.IsSecure(Socket), joined.CarriesCredential(Socket), joined.IsTwoWay(Socket)));
        Assert.Equal((false, false, true), (joined.IsSecure(SilentTransport.Handle), joined.CarriesCredential(SilentTransport.Handle), joined.IsTwoWay(SilentTransport.Handle)));

        // a handle none of them drew is none of theirs, nor one no handle's form holds: neither
        // secure, nor carrying, nor two-way, and closes nothing
        const string Elsewhere = "type=HTTP;ip=127.0.0.1;ordinal=1";
        const string Formless = "nothing";

        Assert.Equal((false, false, false), (joined.IsSecure(Elsewhere), joined.CarriesCredential(Elsewhere), joined.IsTwoWay(Elsewhere)));
        Assert.Equal((false, false, false), (joined.IsSecure(Formless), joined.CarriesCredential(Formless), joined.IsTwoWay(Formless)));

        await joined.Send(new TransportMessage(new byte[] { 1 }, false), drawn);
        await joined.Send(new TransportMessage(new byte[] { 2 }, false), Socket);
        await joined.Send(new TransportMessage(new byte[] { 3 }, false), Elsewhere);
        await scheduler.WhenIdle().WaitAsync(Patience, Cancelled);

        Assert.Equal(["01"], heard);
        Assert.Equal(["send 02"], paired.Calls);

        Assert.True(await joined.CloseConnection(drawn));
        Assert.True(await joined.CloseConnection(Socket));
        Assert.False(await joined.CloseConnection(Elsewhere));
        await scheduler.WhenIdle().WaitAsync(Patience, Cancelled);

        Assert.Equal((ReadyState.Closed, 0), (client.ReadyState, memory.ConnectionHandles.Count));
        Assert.Equal(["send 02", $"close {Socket}"], paired.Calls);
        Assert.Empty(silent.Calls);
    }

    // spec 15.12.17, 15.14
    [Fact]
    public async Task A_joined_transport_pauses_the_connection_on_the_transport_that_drew_it()
    {
        const string ToHttp = "type=HTTP;ip=127.0.0.1;ordinal=1";

        // a handle no transport joined draws
        const string Unknown = "type=OTHER;ip=local;ordinal=1";

        var scheduler = new SerialScheduler();
        await using var memory = new MemoryTransportServer(new MemoryTransportServerOptions { Scheduler = scheduler });
        var webSocket = new PairedTransport(scheduler);
        var http = new PairedTransport(scheduler) { Kind = TransportTypes.Http, Handle = ToHttp };
        await using var joined = new JoinedServerTransport([webSocket, http, memory]);
        await using var client = new MemoryTransportClient(new MemoryTransportClientOptions { Scheduler = scheduler });
        var heard = new List<byte>();

        joined.Message += (message, _) =>
        {
            heard.AddRange(message.Bytes.ToArray());
        };
        await memory.Start();
        await client.Connect(new MemoryTransportClientConnectOptions { Server = memory, CancellationToken = Cancelled });

        var toMemory = Assert.Single(memory.ConnectionHandles);

        joined.Pause(Socket);
        joined.Pause(ToHttp);
        joined.Pause(toMemory);
        joined.Pause(Unknown);
        await client.Send(new TransportMessage(new byte[] { 1 }, false));
        await client.Send(new TransportMessage(new byte[] { 2 }, false));
        await scheduler.WhenIdle().WaitAsync(Patience, Cancelled);

        // * the memory transport holds what its client sent, paused through the join
        Assert.Empty(heard);

        joined.Resume(ToHttp);
        joined.Resume(toMemory);
        joined.Resume(Unknown);
        await scheduler.WhenIdle().WaitAsync(Patience, Cancelled);

        Assert.Equal([1, 2], heard);
        Assert.Equal([$"pause {Socket}"], webSocket.Calls);
        Assert.Equal([$"pause {ToHttp}", $"resume {ToHttp}"], http.Calls);
    }

    [Fact]
    public async Task Refuses_to_join_two_transports_of_one_type()
    {
        await using var first = new MemoryTransportServer();
        await using var second = new MemoryTransportServer();
        var paired = new PairedTransport(new SerialScheduler());

        var twice = Assert.Throws<ArgumentException>(() =>
        {
            return new JoinedServerTransport([first, paired, second]);
        });

        Assert.StartsWith("a join takes one transport of each type: two are MEMORY, whose handles might be one", twice.Message, StringComparison.Ordinal);

        // a join names no type of its own, so no join takes it; nor is any taken alone, nor on
        // another clock than the others
        await using var joined = new JoinedServerTransport([first]);

        Assert.Null(joined.Type);
        Assert.StartsWith(
            "a join takes transports that name the type of their handles, never a join",
            Assert.Throws<ArgumentException>(() =>
            {
                return new JoinedServerTransport([joined, paired]);
            }).Message,
            StringComparison.Ordinal);
        Assert.StartsWith(
            "a join takes one transport at least",
            Assert.Throws<ArgumentException>(() =>
            {
                return new JoinedServerTransport([]);
            }).Message,
            StringComparison.Ordinal);
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        await using var elsewhere = new MemoryTransportServer(new MemoryTransportServerOptions { Clock = clock });

        Assert.StartsWith(
            "a join's transports run on one clock",
            Assert.Throws<ArgumentException>(() =>
            {
                return new JoinedServerTransport([paired, elsewhere]);
            }).Message,
            StringComparison.Ordinal);

        // * one clock is the join's
        await using var together = new JoinedServerTransport([elsewhere, new PairedTransport(new SerialScheduler()) { Clock = clock }]);

        Assert.Same(clock, together.Clock);
    }

    // spec 15.14
    [Fact]
    public async Task Refuses_a_join_for_the_first_of_its_rules_any_transport_breaks_in_the_order_the_rules_are_stated()
    {
        var one = new SteppingClock(DateTimeOffset.UnixEpoch);
        var other = new SteppingClock(DateTimeOffset.UnixEpoch);

        // a transport of a type and a clock, A the in-memory type and B the WebSocket one
        PairedTransport Of(string kind, TimeProvider clock)
        {
            return new PairedTransport(new SerialScheduler()) { Kind = kind, Clock = clock };
        }

        string RefusalOf(IReadOnlyList<IServerTransport> transports)
        {
            return Assert.Throws<ArgumentException>(() =>
            {
                return new JoinedServerTransport(transports);
            }).Message;
        }

        var memory = TransportTypes.Memory;
        var webSocket = TransportTypes.WebSocket;
        await using var join = new JoinedServerTransport([Of(memory, one)]);
        var twoMemory = "a join takes one transport of each type: two are MEMORY, whose handles might be one";
        var never = "a join takes transports that name the type of their handles, never a join";

        // * the type given again is refused before the clock that differs, wherever each comes
        Assert.StartsWith(twoMemory, RefusalOf([Of(memory, one), Of(webSocket, other), Of(memory, one)]), StringComparison.Ordinal);

        // a join among them before a type given again, and before a clock that differs
        Assert.StartsWith(never, RefusalOf([Of(memory, one), Of(memory, one), join]), StringComparison.Ordinal);
        Assert.StartsWith(never, RefusalOf([Of(memory, one), Of(webSocket, other), join]), StringComparison.Ordinal);

        // a type given again on a clock of its own: the type
        Assert.StartsWith(twoMemory, RefusalOf([Of(memory, one), Of(memory, other)]), StringComparison.Ordinal);

        // the first type given again is the one named
        Assert.StartsWith(
            "a join takes one transport of each type: two are WS, whose handles might be one",
            RefusalOf([Of(memory, one), Of(webSocket, one), Of(webSocket, one), Of(memory, one)]),
            StringComparison.Ordinal);
        Assert.StartsWith("a join takes one transport at least", RefusalOf([]), StringComparison.Ordinal);
    }

    [Fact]
    public async Task Keeps_the_clock_its_first_transport_named_as_it_was_joined()
    {
        var clock = new SteppingClock(DateTimeOffset.UnixEpoch);
        var other = new SteppingClock(DateTimeOffset.UnixEpoch);
        var reads = 0;
        var first = new PairedTransport(new SerialScheduler())
        {
            ReadClock = () =>
            {
                reads++;

                return reads == 1 ? clock : other;
            },
        };
        var second = new PairedTransport(new SerialScheduler()) { Kind = TransportTypes.Http, Clock = clock };
        await using var joined = new JoinedServerTransport([first, second]);

        Assert.Equal(1, reads);
        Assert.Same(clock, joined.Clock);
        Assert.Same(clock, joined.Clock);
        Assert.Equal(1, reads);
        Assert.Same(other, first.Clock);
        Assert.Equal(2, reads);
    }

    // spec 15.14
    [Fact]
    public async Task Joins_two_transports_given_no_clock_on_the_platform_s()
    {
        await using var participant = new BrokerParticipant(
            new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }),
            new BrokerParticipantOptions { Heartbeat = Timeout.InfiniteTimeSpan });
        await using var joined = new JoinedServerTransport([new MemoryTransportServer(), participant.Server(new BrokerTransportServerOptions { Names = ["interop"] })]);

        Assert.Same(TimeProvider.System, joined.Clock);

        // * a server built over the join runs on it, refusing nothing
        await using var server = new Server<string>(joined);

        Assert.Same(TimeProvider.System, server.Router.Clock);
    }

    [Fact]
    public async Task Stops_every_transport_it_joined_and_sums_their_gauges()
    {
        var scheduler = new SerialScheduler();
        await using var memory = new MemoryTransportServer(new MemoryTransportServerOptions { Scheduler = scheduler });
        var paired = new PairedTransport(scheduler)
        {
            Held = new Gauges
            {
                Anomalies = ["a socket held twice"],
                Ceilings = new Dictionary<string, long> { ["connections"] = 10_000, ["largestAddressConnections"] = 64 },
                ConnectionHandles = new HashSet<string> { Socket },
                Counts = new Dictionary<string, long> { ["connections"] = 1, ["largestAddressConnections"] = 1 },
            },
        };
        // what counts nothing: its connections as its events told them
        var uncounted = new PairedTransport(scheduler) { Kind = TransportTypes.Http, Handle = "type=HTTP;ip=127.0.0.1;port=50002;ordinal=1" };
        await using var joined = new JoinedServerTransport([memory, paired, uncounted]);
        await using var first = new MemoryTransportClient(new MemoryTransportClientOptions { Scheduler = scheduler });
        await using var second = new MemoryTransportClient(new MemoryTransportClientOptions { Scheduler = scheduler });

        await memory.Start();
        await first.Connect(new MemoryTransportClientConnectOptions { Server = memory, CancellationToken = Cancelled });
        await second.Connect(new MemoryTransportClientConnectOptions { Server = memory, CancellationToken = Cancelled });
        uncounted.Open();

        var gauges = joined.Gauges();

        Assert.Equal(new Dictionary<string, long> { ["connections"] = 4, ["largestAddressConnections"] = 1 }, gauges.Counts);
        Assert.Equal(new Dictionary<string, long> { ["connections"] = 10_000, ["largestAddressConnections"] = 64 }, gauges.Ceilings);
        Assert.Equal(new HashSet<string>([Socket, uncounted.Handle, .. memory.ConnectionHandles]), gauges.ConnectionHandles);
        Assert.Equal(["a socket held twice"], gauges.Anomalies);

        uncounted.Closed();

        Assert.Equal(3, joined.Gauges().Counts["connections"]);

        await joined.Shutdown();
        await scheduler.WhenIdle().WaitAsync(Patience, Cancelled);

        Assert.Equal((ReadyState.Closed, ReadyState.Closed, ReadyState.Closed), (memory.ReadyState, first.ReadyState, second.ReadyState));
        Assert.Equal(["shutdown"], paired.Calls);
        Assert.Equal(["shutdown"], uncounted.Calls);

        // what each counts once stopped: none of the memory's left, the paired one's as it says
        Assert.Equal(new Dictionary<string, long> { ["connections"] = 1, ["largestAddressConnections"] = 1 }, joined.Gauges().Counts);

        // one that fails to stop fails the join's, once every other settled
        var failing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var late = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var failingOne = new PairedTransport(scheduler)
        {
            Kind = TransportTypes.Http,
            Stopping = () =>
            {
                return failing.Task;
            },
        };
        var lateOne = new PairedTransport(scheduler)
        {
            Stopping = () =>
            {
                return late.Task;
            },
        };
        var stopping = new JoinedServerTransport([failingOne, lateOne]).Shutdown();

        failing.SetException(new InvalidOperationException("a stop that fails"));
        await Task.Delay(TimeSpan.FromMilliseconds(50), Cancelled);

        Assert.False(stopping.IsCompleted);
        Assert.Equal(["shutdown"], failingOne.Calls);
        Assert.Equal(["shutdown"], lateOne.Calls);

        late.SetResult();

        var reason = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        {
            return stopping.WaitAsync(Patience, Cancelled);
        });

        Assert.Equal("a stop that fails", reason.Message);
    }

    [Fact]
    public async Task Serves_one_service_offered_once_to_a_client_of_each_transport()
    {
        var scheduler = new SerialScheduler();
        var memory = new MemoryTransportServer();
        var paired = new PairedTransport(scheduler)
        {
            Held = Gauges.Of(new Dictionary<string, long> { ["connections"] = 1 }, [Socket]),
        };
        var joined = new JoinedServerTransport([memory, paired]);
        await using var server = new Server<string>(joined);
        await using var inMemory = new MemoryTransportClient();
        await using var byMemory = new ServiceLink.LinkedClient(new RouterClient(inMemory));
        await using var bySocket = new ServiceLink.LinkedClient(new RouterClient(paired.Client));

        var callers = new List<string>();

        // * offered once, on the one server: each transport's client reaches it, both at once
        InteropHandlers.Offer(server);
        server.Services.Debug += (_, step) =>
        {
            if (step.Direction == DebugDirection.Rx && step.ConnectionHandle is { } connectionHandle)
            {
                lock (callers)
                {
                    callers.Add(connectionHandle);
                }
            }
        };
        await memory.Start();
        await inMemory.Connect(new MemoryTransportClientConnectOptions { Server = memory, CancellationToken = Cancelled });
        paired.Open();

        var echoed = await Task.WhenAll(
            new InteropClient(byMemory).Echo(JsonOf("from memory"))(),
            new InteropClient(bySocket).Echo(JsonOf("from a socket"))()).WaitAsync(Patience, Cancelled);

        Assert.Equal(["from memory", "from a socket"], echoed.Select((value) =>
        {
            return value.GetString();
        }));

        lock (callers)
        {
            Assert.Equal(["type=MEMORY;ip=local;ordinal=1", Socket], callers.Order(StringComparer.Ordinal));
        }

        Assert.Same(joined, server.Transport);
        Assert.Same(joined.Clock, server.Router.Clock);
        Assert.Equal(HealthStatus.Pass, (await server.Health()).Status);

        var gauges = await server.Gauges();

        // both transports' connections counted as one transport's, and none of the router's left out
        Assert.Equal((2L, 0), (gauges.Transport.Counts["connections"], gauges.Router.Orphans));
    }

    // spec 9.11, 15.14: the twin of "a joined transport answers whether a connection takes a
    // procedure by the transport that drew its handle"
    [Fact]
    public async Task A_joined_transport_answers_whether_a_connection_takes_a_procedure_by_the_transport_that_drew_its_handle()
    {
        await using var memory = new MemoryTransportServer(new MemoryTransportServerOptions { Procedures = [new ProcedureAddress(1, 1)] });
        var paired = new PairedTransport(new SerialScheduler()) { Taking = [new ProcedureAddress(1, 2)] };
        await using var joined = new JoinedServerTransport([memory, paired]);
        const string local = "type=MEMORY;ip=local;ordinal=1";

        // * each asked of the transport that drew it, by its handle's type
        Assert.True(joined.TakesProcedure(local, new ProcedureAddress(1, 1)));
        Assert.False(joined.TakesProcedure(local, new ProcedureAddress(1, 2)));
        Assert.True(joined.TakesProcedure(Socket, new ProcedureAddress(1, 2)));
        Assert.False(joined.TakesProcedure(Socket, new ProcedureAddress(1, 1)));
        Assert.Equal([$"takes 1/2 {Socket}", $"takes 1/1 {Socket}"], paired.Calls);

        // a handle no transport of it drew takes none, and is asked of none
        Assert.False(joined.TakesProcedure("type=HTTP;ip=127.0.0.1;port=50003;ordinal=1", new ProcedureAddress(1, 1)));
        Assert.Equal(2, paired.Calls.Count);
    }

    // spec 9.11, 15.14: the twin of "a joined transport asks of procedures only when one of its
    // transports names them"
    [Fact]
    public async Task A_joined_transport_asks_of_procedures_only_when_one_of_its_transports_names_them()
    {
        await using var memory = new MemoryTransportServer();
        await using var unnamed = new JoinedServerTransport([memory, new PairedTransport(new SerialScheduler())]);

        Assert.False(unnamed.NamesProcedures());

        await using var named = new JoinedServerTransport([new MemoryTransportServer(), new PairedTransport(new SerialScheduler()) { Taking = [] }]);

        Assert.True(named.NamesProcedures());

        // * the one that names none takes every procedure, as it would alone
        Assert.True(named.TakesProcedure("type=MEMORY;ip=local;ordinal=1", new ProcedureAddress(9, 9)));
        Assert.False(named.TakesProcedure(Socket, new ProcedureAddress(9, 9)));
    }

    // a WebSocket-typed transport of the tests' own, its one connection paired with a client end:
    // its flags as a test sets them, each envelope handed on in a turn of the scheduler given, and
    // each of its calls recorded
    private sealed class PairedTransport : IServerTransport
    {
        private readonly SerialScheduler _scheduler;
        private readonly TimeProvider _clock = TimeProvider.System;

        public PairedTransport(SerialScheduler scheduler)
        {
            _scheduler = scheduler;
            Client = new ClientEnd(this);
        }

        public event Action<string>? Connection;

        public event Action<TransportMessage, string>? Message;

        public event Action<bool, string>? Close;

        public event Action<bool, string>? Listen;

        public event Action<TransportServerRefusal>? Refusal;

        public event Action<Exception, string>? Error;

        public string? Type
        {
            get
            {
                return ReadType?.Invoke() ?? Kind;
            }
        }

        public string Kind { get; init; } = TransportTypes.WebSocket;

        public string Handle { get; init; } = Socket;

        public Func<Task>? Stopping { get; init; }

        public Func<TimeProvider>? ReadClock { get; init; }

        public Func<string>? ReadType { get; init; }

        public TimeProvider Clock
        {
            get
            {
                return ReadClock?.Invoke() ?? _clock;
            }
            init
            {
                _clock = value;
            }
        }

        public bool IsSecured { get; init; } = true;

        public bool IsCarrying { get; init; }

        public bool IsBothWays { get; init; } = true;

        public Gauges? Held { get; init; }

        // the procedures its connection takes, each ask recorded; none, every one, and never asked
        public IReadOnlyList<ProcedureAddress>? Taking { get; init; }

        public ClientEnd Client { get; }

        public List<string> Calls { get; } = [];

        public void Open()
        {
            Connection?.Invoke(Handle);
        }

        public void Deliver(TransportMessage message)
        {
            Message?.Invoke(message, Handle);
        }

        public void Told(bool isHeld)
        {
            Listen?.Invoke(isHeld, Handle);
        }

        public void Refuse(TransportServerRefusal refusal)
        {
            Refusal?.Invoke(refusal);
        }

        public void Fail(Exception reason)
        {
            Error?.Invoke(reason, Handle);
        }

        public void Closed()
        {
            Close?.Invoke(false, Handle);
        }

        public bool IsSecure(string connectionHandle)
        {
            return IsSecured;
        }

        public bool CarriesCredential(string connectionHandle)
        {
            return IsCarrying;
        }

        public bool IsTwoWay(string connectionHandle)
        {
            return IsBothWays;
        }

        public bool NamesProcedures()
        {
            return Taking is not null;
        }

        public bool TakesProcedure(string connectionHandle, ProcedureAddress address)
        {
            lock (Calls)
            {
                Calls.Add($"takes {address.ServiceId}/{address.ProcedureId} {connectionHandle}");
            }

            return Taking is null || Taking.Contains(address);
        }

        public Gauges? Gauges()
        {
            return Held;
        }

        public Task<bool> CloseConnection(string connectionHandle)
        {
            Calls.Add($"close {connectionHandle}");

            return Task.FromResult(true);
        }

        public Task Shutdown()
        {
            Calls.Add("shutdown");

            return Stopping?.Invoke() ?? Task.CompletedTask;
        }

        // each pause and resume recorded, holding nothing: no test of this one's hands it an
        // envelope while paused
        public void Pause(string connectionHandle)
        {
            lock (Calls)
            {
                Calls.Add($"pause {connectionHandle}");
            }
        }

        public void Resume(string connectionHandle)
        {
            lock (Calls)
            {
                Calls.Add($"resume {connectionHandle}");
            }
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            var bytes = message.Bytes.ToArray();

            lock (Calls)
            {
                Calls.Add($"send {Convert.ToHexString(bytes)}");
            }

            _scheduler.Post(() =>
            {
                Client.Deliver(bytes);
            });

            return Task.CompletedTask;
        }

        // what the client's router sends, handed to the server in a turn of the scheduler's own
        public void Receive(byte[] bytes)
        {
            _scheduler.Post(() =>
            {
                Deliver(new TransportMessage(bytes, false));
            });
        }
    }

    // a transport of the tests' own that says nothing of a connection's flags, each the default its
    // interface gives, and records each call it is given
    private sealed class SilentTransport : IServerTransport
    {
        public const string Handle = "type=WORKER;ip=local;ordinal=1";

        public event Action<string>? Connection
        {
            add
            {
            }

            remove
            {
            }
        }

        public event Action<TransportMessage, string>? Message
        {
            add
            {
            }

            remove
            {
            }
        }

        public event Action<bool, string>? Close
        {
            add
            {
            }

            remove
            {
            }
        }

        public string? Type
        {
            get
            {
                return "WORKER";
            }
        }

        public TimeProvider Clock
        {
            get
            {
                return TimeProvider.System;
            }
        }

        public List<string> Calls { get; } = [];

        public Task<bool> CloseConnection(string connectionHandle)
        {
            Calls.Add($"close {connectionHandle}");

            return Task.FromResult(true);
        }

        // each pause and resume recorded, holding nothing: it hands nothing on
        public void Pause(string connectionHandle)
        {
            Calls.Add($"pause {connectionHandle}");
        }

        public void Resume(string connectionHandle)
        {
            Calls.Add($"resume {connectionHandle}");
        }

        public Task Shutdown()
        {
            Calls.Add("shutdown");

            return Task.CompletedTask;
        }

        public Task Send(TransportMessage message, string connectionHandle)
        {
            Calls.Add($"send {connectionHandle}");

            return Task.CompletedTask;
        }
    }

    // the client's end of the paired transport's one connection, secure
    private sealed class ClientEnd(PairedTransport server) : IRouterClientTransport
    {
        // its router paused and resumed it, which hands what it hands all the same: no test of
        // this one's reaches a bound
        public void Pause()
        {
        }

        public void Resume()
        {
        }

        public TimeProvider Clock
        {
            get
            {
                return TimeProvider.System;
            }
        }

        public event Action<TransportMessage>? Message;

        public event Action<bool, bool>? Close
        {
            add
            {
            }

            remove
            {
            }
        }

        public bool IsSecure
        {
            get
            {
                return true;
            }
        }

        public void Deliver(byte[] bytes)
        {
            Message?.Invoke(new TransportMessage(bytes, false));
        }

        public Task Send(TransportMessage message)
        {
            server.Receive(message.Bytes.ToArray());

            return Task.CompletedTask;
        }
    }

    // spec 15.14
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Asks_every_transport_it_joined_though_one_throws_as_it_is_asked_its_stop_and_its_dispose_failing_with_it(bool isDisposed)
    {
        Func<Task> asked = () =>
        {
            throw new IOException("asked");
        };
        var memory = new MemoryTransportServer();

        // * the first asked throws within its call, its stop where it has no dispose
        IServerTransport throwing = isDisposed
            ? new ActingServerTransport { Ending = asked }
            : new PairedTransport(new SerialScheduler()) { Stopping = asked };
        var joined = new JoinedServerTransport([throwing, memory]);

        await memory.Start();
        Assert.Equal("asked", await Acting.OutcomeOf(isDisposed ? joined.DisposeAsync().AsTask() : joined.Shutdown()));
        Assert.Equal(ReadyState.Closed, memory.ReadyState);
    }

    // decision 0003
    [Fact]
    public async Task Asks_once_a_transport_that_disposes_of_its_join_within_its_own_dispose_every_dispose_settling()
    {
        JoinedServerTransport? joined = null;
        var isWithin = false;
        Task? within = null;
        var acting = new ActingServerTransport
        {
            Ending = () =>
            {
                // ! once alone, and set first: with nothing kept, each would make another
                if (!isWithin)
                {
                    isWithin = true;
                    within = joined?.DisposeAsync().AsTask();
                }

                return Task.CompletedTask;
            },
        };
        var silent = new SilentTransport();

        joined = new JoinedServerTransport([acting, silent]);

        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(joined.DisposeAsync().AsTask()));
        Assert.Equal(Acting.Settled, await Acting.OutcomeOf(Assert.IsAssignableFrom<Task>(within)));
        Assert.Equal(1, acting.Ended);
        Assert.Equal(["shutdown"], silent.Calls);
    }

    // decision 0003
    [Fact]
    public async Task Refuses_a_start_once_disposed_its_state_kept_and_disposes_once_stopping_it_first()
    {
        var memory = new MemoryTransportServer();
        await using var participant = new BrokerParticipant(new MemoryBroker().Adapter(new MemoryBrokerAdapterOptions { Id = "ada" }));
        var broker = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        // what cannot be disposed: stopped alone
        var silent = new SilentTransport();
        var joined = new JoinedServerTransport([memory, broker, silent]);

        await memory.Start();
        await broker.Start();

        // * two disposes: each transport it joined disposed once, stopped first, which both settle with
        await Task.WhenAll(joined.DisposeAsync().AsTask(), joined.DisposeAsync().AsTask());
        Assert.Equal((ReadyState.Closed, ReadyState.Closed), (memory.ReadyState, broker.ReadyState));
        Assert.Equal(["shutdown"], silent.Calls);

        // * a start of a transport it joined, after it: its application's misuse, its state kept
        Assert.Equal("the transport server is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return memory.Start();
        })).Message);
        Assert.Equal("the transport server is disposed", (await Assert.ThrowsAsync<ObjectDisposedException>(() =>
        {
            return broker.Start();
        })).Message);
        Assert.Equal((ReadyState.Closed, ReadyState.Closed), (memory.ReadyState, broker.ReadyState));

        // * a later dispose settles with the first, nothing asked again
        await joined.DisposeAsync();
        Assert.Equal(["shutdown"], silent.Calls);
    }
}
