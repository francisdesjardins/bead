namespace Bead.Tests;

/// <summary>
/// The end of an adapter a test starts itself, its stop as the test ends: an adapter holds nothing
/// past its stop, so it has no dispose (decision 0003).
/// </summary>
internal static class AdapterEnd
{
    /// <summary>Stops <paramref name="adapter"/> as what this gives is disposed.</summary>
    public static AdapterEnd<TAdapter> Of<TAdapter>(TAdapter adapter)
        where TAdapter : IBrokerAdapter
    {
        return new AdapterEnd<TAdapter>(adapter);
    }
}

/// <summary>What stops an adapter as it is disposed.</summary>
internal sealed class AdapterEnd<TAdapter>(TAdapter adapter) : IAsyncDisposable
    where TAdapter : IBrokerAdapter
{
    /// <summary>The adapter it stops.</summary>
    public TAdapter Adapter
    {
        get
        {
            return adapter;
        }
    }

    /// <inheritdoc/>
    public async ValueTask DisposeAsync()
    {
        await adapter.Stop();
    }
}
