namespace Bead.Transport.WebSockets;

/// <summary>What a source is a source of (debugging 14.2).</summary>
internal enum DebugSide
{
    /// <summary>A client.</summary>
    Client,

    /// <summary>A broker's participant.</summary>
    Participant,

    /// <summary>A server.</summary>
    Server,
}

/// <summary>
/// A part of an application that a debugging point shows: a server's, a client's or a participant's
/// source, which the application registers and reads nothing of.
/// </summary>
public sealed class DebugSource
{
    private readonly DebugSourceOptions _options;
    private readonly Func<Action<IDebugTold>, IDisposable> _watch;

    internal DebugSource(DebugSide side, DebugSourceOptions options, Func<Action<IDebugTold>, IDisposable> watch)
    {
        Side = side;
        _options = options;
        _watch = watch;
    }

    /// <summary>What a tool calls it.</summary>
    internal string Name
    {
        get
        {
            return _options.Name;
        }
    }

    /// <summary>What it is a source of.</summary>
    internal DebugSide Side { get; }

    /// <summary>Its registry's exposition, or none.</summary>
    internal string? Exposition()
    {
        return _options.Exposition?.Invoke();
    }

    /// <summary>
    /// Listens to its events, told on whichever thread makes them; what it returns stops listening
    /// once disposed.
    /// </summary>
    internal IDisposable Watch(Action<IDebugTold> listener)
    {
        return _watch(listener);
    }
}

/// <summary>What a source is given beside what it shows.</summary>
public sealed record DebugSourceOptions
{
    /// <summary>What a tool calls it.</summary>
    public required string Name { get; init; }

    /// <summary>
    /// What a tool reads as its metrics: its registry's exposition, or that text with the
    /// application's own families in it. None when not given; a participant's source has none.
    /// </summary>
    public Func<string?>? Exposition { get; init; }
}
