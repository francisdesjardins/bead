using System.Net;
using System.Net.Sockets;

namespace Bead.Tests;

/// <summary>
/// A relay on the loopback to a server, which reads what it writes at a rate until it is freed: the
/// socket of a client that reads all along, and slowly.
/// </summary>
internal sealed class SlowRelay : IAsyncDisposable
{
    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly CancellationTokenSource _ended = new();
    private readonly Task _accepting;
    private volatile bool _isFree;
    private volatile bool _isHeld;

    /// <summary>A relay to the port given, reading so many bytes a second.</summary>
    public SlowRelay((int Port, int BytesPerSecond) server)
    {
        _listener.Start();
        _accepting = Accept(server);
    }

    /// <summary>The port a client connects to.</summary>
    public int Port
    {
        get
        {
            return ((IPEndPoint)_listener.LocalEndpoint).Port;
        }
    }

    /// <summary>From now on, reads as fast as its server writes.</summary>
    public void Free()
    {
        _isFree = true;
    }

    /// <summary>From now on, reads nothing of what its server writes.</summary>
    public void Hold()
    {
        _isHeld = true;
    }

    public async ValueTask DisposeAsync()
    {
        await _ended.CancelAsync();
        _listener.Dispose();
        await _accepting;
        _ended.Dispose();
    }

    private async Task Accept((int Port, int BytesPerSecond) server)
    {
        var links = new List<Task>();

        try
        {
            while (true)
            {
                links.Add(Link(await _listener.AcceptTcpClientAsync(_ended.Token), server));
            }
        }
        catch (Exception reason) when (reason is OperationCanceledException or SocketException or ObjectDisposedException)
        {
            // disposed
        }

        await Task.WhenAll(links);
    }

    private async Task Link(TcpClient client, (int Port, int BytesPerSecond) server)
    {
        using var inward = client;
        using var outward = new TcpClient();

        try
        {
            await outward.ConnectAsync(IPAddress.Loopback, server.Port, _ended.Token);
            await Task.WhenAny(
                inward.GetStream().CopyToAsync(outward.GetStream(), _ended.Token),
                Slowly((outward.GetStream(), inward.GetStream()), server.BytesPerSecond));
        }
        catch (Exception reason) when (reason is IOException or OperationCanceledException or SocketException)
        {
            // its link ended
        }
    }

    // twenty reads a second of a twentieth of the rate each
    private async Task Slowly((Stream From, Stream To) way, int bytesPerSecond)
    {
        var buffer = new byte[bytesPerSecond / 20];
        int read;

        while ((read = await way.From.ReadAsync(buffer, _ended.Token)) > 0)
        {
            await way.To.WriteAsync(buffer.AsMemory(0, read), _ended.Token);

            if (_isHeld)
            {
                await Task.Delay(Timeout.InfiniteTimeSpan, _ended.Token);
            }

            if (!_isFree)
            {
                await Task.Delay(50, _ended.Token);
            }
        }
    }
}
