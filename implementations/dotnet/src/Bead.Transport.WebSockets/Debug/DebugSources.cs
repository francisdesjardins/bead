namespace Bead.Transport.WebSockets;

/// <summary>A source registered, by the number its records carry.</summary>
internal sealed record RegisteredSource
{
    /// <summary>Its number, from 1.</summary>
    public required int Id { get; init; }

    /// <summary>The source.</summary>
    public required DebugSource Source { get; init; }
}

/// <summary>What hears of the sources: each registered, those already there first, and each withdrawn.</summary>
internal interface IDebugSourcesListener
{
    /// <summary>A source is there.</summary>
    void Registered(RegisteredSource registered);

    /// <summary>The source of that number is there no more.</summary>
    void Withdrawn(int id);
}

/// <summary>
/// The sources of one process, for one debugging point or several (debugging 14.2; decision 0065):
/// the servers, the clients and the participants an application registers. Any thread calls it.
/// </summary>
public sealed class DebugSources
{
    // ! held while a listener is told, so each hears one order, and a source stops before its
    // withdrawal returns
    private readonly Lock _gate = new();
    private readonly SortedDictionary<int, RegisteredSource> _held = [];
    private readonly List<IDebugSourcesListener> _listeners = [];
    private int _last;

    /// <summary>The sources registered, in the order they were.</summary>
    internal IReadOnlyList<RegisteredSource> List()
    {
        lock (_gate)
        {
            return [.. _held.Values];
        }
    }

    /// <summary>Registers a source; what it returns withdraws it once disposed.</summary>
    public IDisposable Register(DebugSource source)
    {
        ArgumentNullException.ThrowIfNull(source);

        lock (_gate)
        {
            _last += 1;

            var registered = new RegisteredSource { Id = _last, Source = source };

            _held.Add(registered.Id, registered);

            foreach (var listener in _listeners)
            {
                listener.Registered(registered);
            }

            return new Stop(() =>
            {
                Withdraw(registered.Id);
            });
        }
    }

    /// <summary>Tells <paramref name="listener"/> every source, now and later; what it returns stops telling it once disposed.</summary>
    internal IDisposable Follow(IDebugSourcesListener listener)
    {
        lock (_gate)
        {
            _listeners.Add(listener);

            foreach (var registered in _held.Values)
            {
                listener.Registered(registered);
            }
        }

        return new Stop(() =>
        {
            lock (_gate)
            {
                _listeners.Remove(listener);
            }
        });
    }

    private void Withdraw(int id)
    {
        lock (_gate)
        {
            _held.Remove(id);

            foreach (var listener in _listeners)
            {
                listener.Withdrawn(id);
            }
        }
    }
}
