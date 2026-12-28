using System.Collections.Concurrent;

namespace Bead.Tests;

/// <summary>
/// <see cref="Reporter"/>: what a program's parts report, given to one function, the twin of the
/// TypeScript side's <c>reports.test.ts</c>.
/// </summary>
public sealed class ReportsTests
{
    [Fact]
    public async Task Gives_one_function_a_servers_reports_under_their_connection_and_a_parts_under_its_name()
    {
        var cancelled = TestContext.Current.CancellationToken;
        var scheduler = new SerialScheduler();
        var told = new List<PartReport>();
        var handles = new List<string>();
        var thrown = new InvalidOperationException("one line\nand another");
        var transport = new MemoryTransportServer(new MemoryTransportServerOptions { Scheduler = scheduler });
        await using var server = new Server<object>(transport);
        await using var client = new MemoryTransportClient(new MemoryTransportClientOptions { Scheduler = scheduler });

        Reporter.Attach(server, told.Add);
        transport.Connection += (connectionHandle) =>
        {
            handles.Add(connectionHandle);

            throw thrown;
        };
        await transport.Start();
        await client.Connect(new MemoryTransportClientConnectOptions { Server = transport, CancellationToken = cancelled });
        await scheduler.WhenIdle();

        Reporter.Of("gateway", told.Add)(thrown);

        var handle = Assert.Single(handles);

        Assert.Equal(
            [
                new PartReport { Line = handle + ": one line\\nand another", Part = "server", Error = thrown, ConnectionHandle = handle },
                new PartReport { Line = "gateway: one line\\nand another", Part = "gateway", Error = thrown },
            ],
            told);
    }

    // spec 15.1: a wiring listens to no server's participant of its own
    [Fact]
    public async Task Hears_once_through_its_servers_transport_what_a_brokers_participant_reports()
    {
        await using var pair = await BrokerPair.Of();
        var peer = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" });
        var told = new ConcurrentQueue<PartReport>();
        await using var server = new Server<object>(pair.Server);

        Reporter.Attach(server, told.Enqueue);
        await peer.Start();
        // * a message that is no parcel
        await peer.Publish(new BrokerPublication { Topic = ["bead", "i", "server"], Payload = (byte[])[0xB1] });
        await BrokerPair.Until(
            () =>
            {
                return !told.IsEmpty;
            },
            "its report");
        await pair.Scheduler.WhenIdle();

        var report = Assert.Single(told);

        Assert.Equal(("no connection: a message to the inbox of server is no parcel: 1 byte, under a parcel's 28", "server"), (report.Line, report.Part));
    }

    // spec 15.21
    [Fact]
    public async Task Hears_through_its_servers_transport_disposed_first_the_reconnection_a_brokers_participants_stop_ends()
    {
        var broker = new MemoryBroker();
        var adapter = broker.Adapter(new MemoryBrokerAdapterOptions { Id = "ada" });
        var participant = new BrokerParticipant(adapter, new BrokerParticipantOptions
        {
            Reconnect = new TransportClientReconnectOptions { Delay = new TransportClientReconnectDelay(TimeSpan.FromMinutes(1)) },
        });
        var transport = participant.Server(new BrokerTransportServerOptions { Names = ["interop"] });
        var server = new Server<object>(transport);
        var told = new ConcurrentQueue<string>();

        Reporter.Attach(server, (report) =>
        {
            told.Enqueue(report.Line);
        });
        await transport.Start();
        // * its link lost, each attempt refused until its stop
        await adapter.LoseThenStart();
        await server.DisposeAsync();
        Assert.Empty(told);
        await participant.DisposeAsync();

        Assert.Equal(["no connection: the link of ada went down, and its reconnection ended: the reconnection was cancelled"], told);
    }

    // spec 9.0, 15.1: a delegate of several functions is several listeners
    [Fact]
    public async Task Calls_each_function_joined_in_one_report_whatever_another_throws()
    {
        var cancelled = TestContext.Current.CancellationToken;
        var told = new ConcurrentQueue<string>();
        var opened = new ConcurrentQueue<string>();
        var broker = new MemoryBroker();
        await using var participant = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
        await using var peer = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" }));
        var transport = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], MaximumConnections = 1 });
        await using var server = new Server<object>(transport);
        Action<PartReport> report = (_) =>
        {
            throw new InvalidOperationException("the first function throws");
        };

        report += (each) =>
        {
            told.Enqueue(each.Line);
        };
        Reporter.Of("gateway", report)(new InvalidOperationException("an error"));
        Reporter.Attach(server, report);
        transport.Connection += opened.Enqueue;
        await transport.Start();
        await peer.Client().Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = cancelled });
        await BrokerPair.Until(
            () =>
            {
                return !opened.IsEmpty;
            },
            "its one place taken");
        await Assert.ThrowsAnyAsync<Exception>(async () =>
        {
            await peer.Client().Connect(new BrokerTransportClientConnectOptions { Server = "interop", CancellationToken = cancelled });
        });
        await BrokerPair.Until(
            () =>
            {
                return told.Count >= 3;
            },
            "its refusal told");

        // * a refusal's own throw, told both functions as an error, then the refusal told the second
        Assert.Equal(["gateway: an error", "no connection: the first function throws", "refused 503 busy"], told);
    }
}
