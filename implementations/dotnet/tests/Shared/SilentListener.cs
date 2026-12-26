using System.Net;
using System.Net.Sockets;

namespace Bead.Tests;

/// <summary>
/// A server that takes each socket on the loopback and answers nothing: what connects to it stays
/// pending, and it counts what reached it.
/// </summary>
internal sealed class SilentListener : IAsyncDisposable
{
    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly List<TcpClient> _taken = [];
    private readonly CancellationTokenSource _stop = new();
    private readonly Task _taking;

    public SilentListener()
    {
        _listener.Start();
        _taking = Taking();
    }

    public int Port
    {
        get
        {
            return ((IPEndPoint)_listener.LocalEndpoint).Port;
        }
    }

    /// <summary>The sockets that reached it.</summary>
    public int Reached
    {
        get
        {
            lock (_taken)
            {
                return _taken.Count;
            }
        }
    }

    public async ValueTask DisposeAsync()
    {
        await _stop.CancelAsync();
        await _taking;
        _listener.Dispose();

        foreach (var taken in _taken)
        {
            taken.Dispose();
        }

        _stop.Dispose();
    }

    private async Task Taking()
    {
        try
        {
            while (true)
            {
                var taken = await _listener.AcceptTcpClientAsync(_stop.Token);

                lock (_taken)
                {
                    _taken.Add(taken);
                }
            }
        }
        catch (OperationCanceledException)
        {
            // its test is over
        }
    }
}
