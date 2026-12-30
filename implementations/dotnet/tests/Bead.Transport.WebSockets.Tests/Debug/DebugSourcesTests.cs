using System.Collections.Concurrent;
using Microsoft.Extensions.Time.Testing;

namespace Bead.Transport.WebSockets.Tests;

/// <summary><see cref="DebugSources"/> and each kind of source: what a debugging point has to show.</summary>
public sealed class DebugSourcesTests
{
    // constants

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    // helpers

    private sealed class Listener(List<string> told) : IDebugSourcesListener
    {
        public void Registered(RegisteredSource registered)
        {
            told.Add($"{registered.Id} {registered.Source.Name}");
        }

        public void Withdrawn(int id)
        {
            told.Add($"{id} withdrawn");
        }
    }

    // what a source told, each awaited in its turn: a memory link tells from its own threads
    private sealed class Heard
    {
        private readonly BlockingCollection<IDebugTold> _told = [];

        public void Add(IDebugTold told)
        {
            _told.Add(told);
        }

        public async Task<IDebugTold> Next()
        {
            return await Task.Run(() =>
            {
                return _told.TryTake(out var told, (int)Patience.TotalMilliseconds, Cancelled) ? told : throw new TimeoutException("nothing more was told");
            }, Cancelled);
        }

        public int Count
        {
            get
            {
                return _told.Count;
            }
        }
    }

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    private static string WhatOf(IDebugTold told)
    {
        return told switch
        {
            ToldCall call => $"call {call.Event.Direction} {call.Event.ProcedureName}",
            ToldEnvelope envelope => $"envelope {envelope.Direction} {envelope.Envelope.Header.Kind}",
            ToldConnection connection => $"connection {connection.ConnectionHandle} {connection.IsOpen} at {connection.At.ToUnixTimeMilliseconds()}",
            _ => "",
        };
    }

    // definition

    // debugging 14.2
    [Fact]
    public void A_source_takes_the_next_number_from_1_never_given_again_and_one_withdrawn_is_told_once()
    {
        var sources = new DebugSources();
        var told = new List<string>();
        var first = sources.Register(new HandSource { Name = "first" }.Source());
        var following = sources.Follow(new Listener(told));

        sources.Register(new HandSource { Name = "second" }.Source());
        first.Dispose();
        first.Dispose();
        sources.Register(new HandSource { Name = "third" }.Source());
        following.Dispose();
        sources.Register(new HandSource { Name = "fourth" }.Source());

        Assert.Equal(["1 first", "2 second", "1 withdrawn", "3 third"], told);
        Assert.Equal([2, 3, 4], sources.List().Select((registered) =>
        {
            return registered.Id;
        }));
    }

    // debugging 14.1 and 14.6
    [Fact]
    public async Task A_source_of_a_server_listens_while_it_is_watched_alone_and_tells_its_connections_opened_and_closed()
    {
        var clock = new FakeTimeProvider(DateTimeOffset.FromUnixTimeMilliseconds(1_000));
        var transport = new MemoryTransportServer(new MemoryTransportServerOptions { Clock = clock });
        await using var server = new Server<string>(transport);
        var source = ServerDebugSource.Of(server, new DebugSourceOptions
        {
            Name = "gateway",
            Exposition = () =>
            {
                return "its families";
            },
        });
        var heard = new Heard();

        Greeter.Offer(server);
        await transport.Start();
        Assert.False(server.Services.IsDebugging);

        var stop = source.Watch(heard.Add);

        Assert.True(server.Services.IsDebugging);

        var client = new Client<MemoryTransportClient>(new MemoryTransportClient(new MemoryTransportClientOptions { Clock = clock }));

        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = transport, CancellationToken = Cancelled });
        await Greeter.CallOf(client)("a payload").WaitAsync(Patience, Cancelled);

        const string Handle = "type=MEMORY;ip=local;ordinal=1";
        var told = new List<string>();

        // the call's last step can come after its answer, so the client closes once the source told it (14.6)
        for (var index = 0; index < 5; index += 1)
        {
            told.Add(WhatOf(await heard.Next()));
        }

        await client.DisposeAsync();
        told.Add(WhatOf(await heard.Next()));

        Assert.Equal(
            [
                $"connection {Handle} True at 1000",
                "envelope Rx Request",
                "call Rx greet",
                "envelope Tx Result",
                "call Tx greet",
                $"connection {Handle} False at 1000",
            ],
            told);

        stop.Dispose();
        Assert.False(server.Services.IsDebugging);

        // * a connection told no more once its watch stopped: the server heard it before the wait ends
        var opened = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        transport.Connection += (_) =>
        {
            opened.TrySetResult();
        };

        await using var later = new Client<MemoryTransportClient>(new MemoryTransportClient(new MemoryTransportClientOptions { Clock = clock }));

        await later.Transport.Connect(new MemoryTransportClientConnectOptions { Server = transport, CancellationToken = Cancelled });
        await opened.Task.WaitAsync(Patience, Cancelled);
        Assert.Equal(0, heard.Count);
        Assert.Equal((DebugSide.Server, "gateway", "its families"), (source.Side, source.Name, source.Exposition()));
    }

    // debugging 14.6
    [Fact]
    public async Task A_source_of_a_client_tells_its_connection_closed_as_it_closes_and_as_a_reconnection_replaces_it()
    {
        await using var transport = new MemoryTransportServer();

        await transport.Start();

        await using var client = new Client<MemoryTransportClient>(
            new MemoryTransportClient(new MemoryTransportClientOptions { Clock = new FakeTimeProvider(DateTimeOffset.FromUnixTimeMilliseconds(1_000)) }));
        var source = ClientDebugSource.Of(client, new DebugSourceOptions { Name = "uplink" });
        var heard = new Heard();

        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = transport, CancellationToken = Cancelled });

        var stop = source.Watch(heard.Add);

        Assert.True(client.Services.IsDebugging);
        await client.Reconnect().WaitAsync(Patience, Cancelled);

        var replaced = WhatOf(await heard.Next());

        await client.Disconnect().WaitAsync(Patience, Cancelled);

        var closed = WhatOf(await heard.Next());

        stop.Dispose();

        Assert.Equal("connection server False at 1000", replaced);
        Assert.Equal(replaced, closed);
        Assert.False(client.Services.IsDebugging);
        Assert.Equal((DebugSide.Client, "uplink", null), (source.Side, source.Name, source.Exposition()));
    }

    // debugging 14.4 and 14.6
    [Fact]
    public async Task A_source_of_a_client_tells_how_a_call_that_got_no_answer_ended_its_time_passed_its_cancel_or_its_connection_s_close()
    {
        await using var transport = new MemoryTransportServer();
        await using var server = new Server<string>(transport);
        await using var client = new Client<MemoryTransportClient>(new MemoryTransportClient());
        using var cancelling = new CancellationTokenSource();
        var service = new ServiceServer<Greeter>([Greeter.Greet]);
        var never = new TaskCompletionSource();
        var heard = new Heard();

        service.On(Greeter.Greet, (_, _) =>
        {
            return never.Task;
        });
        service.Offer(server);
        await transport.Start();
        await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = transport, CancellationToken = Cancelled });

        var stop = ClientDebugSource.Of(client, new DebugSourceOptions { Name = "uplink" }).Watch(heard.Add);
        var greet = Greeter.CallOf(client);

        await Assert.ThrowsAsync<TimeoutException>(() =>
        {
            return greet("too long", new RequestOptions { Timeout = TimeSpan.FromMilliseconds(10) });
        });

        var cancelled = greet("no more", new RequestOptions { CancellationToken = cancelling.Token });

        await cancelling.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
        {
            return cancelled;
        });

        var closed = greet("gone", new RequestOptions { Timeout = Timeout.InfiniteTimeSpan });

        await client.Disconnect().WaitAsync(Patience, Cancelled);
        await Assert.ThrowsAsync<DisconnectException>(() =>
        {
            return closed;
        });

        var ends = new List<string>();
        var closes = 0;

        // the last call's failure and the close that ends it come in either order
        while (ends.Count < 3 || closes == 0)
        {
            var told = await heard.Next();

            closes += told is ToldConnection { ConnectionHandle: "server", IsOpen: false } ? 1 : 0;

            if (told is ToldCall { Event.Direction: DebugDirection.Rx })
            {
                ends.Add(DebugRecords.Of(1, told)["error"]?["outcome"]?.GetValue<string>() ?? "none");
            }
        }

        stop.Dispose();
        Assert.Equal(["timeout", "cancelled", "closed"], ends);
        Assert.Equal(1, closes);
    }

    // debugging 14.2
    [Fact]
    public async Task A_source_of_a_participant_tells_its_own_events_and_has_no_exposition()
    {
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "field" }));
        var source = ParticipantDebugSource.Of(participant, new DebugSourceOptions
        {
            Name = "field",
            Exposition = () =>
            {
                return "never asked";
            },
        });
        var heard = new Heard();
        var stop = source.Watch(heard.Add);

        Assert.True(participant.IsDebugging);
        await participant.Start().WaitAsync(Patience, Cancelled);

        var told = Assert.IsType<ToldParticipant>(await heard.Next());

        stop.Dispose();

        Assert.NotEmpty(told.Event.Event);
        Assert.False(participant.IsDebugging);
        Assert.Equal((DebugSide.Participant, null), (source.Side, source.Exposition()));
    }
}
