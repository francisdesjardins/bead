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
        var told = new List<Report>();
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
                new Report { Line = handle + ": one line\\nand another", Part = "server", Error = thrown, ConnectionHandle = handle },
                new Report { Line = "gateway: one line\\nand another", Part = "gateway", Error = thrown },
            ],
            told);
    }

    // spec 15.1: a wiring listens to no server's participant of its own
    [Fact]
    public async Task Hears_once_through_its_servers_transport_what_a_brokers_participant_reports()
    {
        await using var pair = await BrokerPair.Of();
        var peer = pair.Broker.Adapter(new MemoryBrokerAdapterOptions { Id = "peer" });
        var told = new ConcurrentQueue<Report>();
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
}
