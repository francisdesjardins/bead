namespace Bead.Transport.WebSockets;

/// <summary>What runs <paramref name="stop"/> once, as it is first disposed.</summary>
internal sealed class Stop(Action stop) : IDisposable
{
    private Action? _stop = stop;

    public void Dispose()
    {
        Interlocked.Exchange(ref _stop, null)?.Invoke();
    }
}
