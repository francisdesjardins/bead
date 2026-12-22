using System.Net;
using System.Net.Sockets;
using Amqp;

namespace Bead.Transport.Amqp.Tests;

/// <summary>The transport interface AMQP.Net Lite uses on a connected socket.</summary>
public sealed class AmqpDialingTests
{
    [Fact]
    public async Task The_AMQP_transport_reads_and_writes_single_and_batched_buffers()
    {
        var token = TestContext.Current.CancellationToken;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var address = new Address($"amqp://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}");
        var provider = new RacingTransportProvider(TimeProvider.System, token);
        var transport = await provider.CreateAsync(address).WaitAsync(token);

        try
        {
            using var peer = await listener.AcceptTcpClientAsync(token);
            using var stream = peer.GetStream();
            var received = new byte[4];

            transport.Send(new ByteBuffer(new byte[] { 0, 1, 0 }, 1, 1, 3));
            await transport.SendAsync([new ByteBuffer(new byte[] { 2 }, 0, 1, 1)], 1);
            await transport.SendAsync(
                [new ByteBuffer(new byte[] { 3 }, 0, 1, 1), new ByteBuffer(new byte[] { 0, 4 }, 1, 1, 2)], 2);
            await stream.ReadExactlyAsync(received, token);
            Assert.Equal(new byte[] { 1, 2, 3, 4 }, received);

            await stream.WriteAsync(new byte[] { 5, 6 }, token);
            Assert.Equal(1, transport.Receive(received, 1, 1));
            Assert.Equal(1, await transport.ReceiveAsync(received, 2, 1).WaitAsync(token));
            Assert.Equal(new byte[] { 1, 5, 6, 4 }, received);
        }
        finally
        {
            transport.Close();
        }
    }
}
