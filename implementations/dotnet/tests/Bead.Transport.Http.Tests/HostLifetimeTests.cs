using Bead.Transcoding.Http;
using Bead.Transport.WebSockets;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Hosting.Internal;

namespace Bead.Transport.Http.Tests;

public sealed class HostLifetimeTests
{
    [Fact]
    public async Task Leaves_the_process_s_signals_to_its_application_on_each_host_a_server_builds()
    {
        var built = new List<WebApplication>();
        var start = new TransportServerStartOptions { FindOpenPort = true, CancellationToken = TestContext.Current.CancellationToken };

        await using var http = new HttpTransportServer();
        await using var webSocket = new WebSocketTransportServer();
        await using var memory = new MemoryTransportServer();
        await using var gateway = new HttpGateway(new HttpGatewayOptions { Routes = [], Transport = memory });

        http.Built += built.Add;
        webSocket.Built += built.Add;
        gateway.Built += built.Add;
        await http.Start(start);
        await webSocket.Start(start);
        await gateway.Start(new HttpGatewayStartOptions { FindOpenPort = true, CancellationToken = start.CancellationToken });

        Assert.Equal(3, built.Count);

        // ! the platform's own takes SIGINT and SIGTERM, and cancels its host's start on one
        Assert.All(built, (application) =>
        {
            Assert.IsNotType<ConsoleLifetime>(application.Services.GetRequiredService<IHostLifetime>());
        });
    }
}
