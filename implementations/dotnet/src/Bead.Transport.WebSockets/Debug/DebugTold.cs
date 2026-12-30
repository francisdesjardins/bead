namespace Bead.Transport.WebSockets;

/// <summary>
/// What a source tells while it is watched: a <see cref="ToldCall"/>, a <see cref="ToldEnvelope"/>,
/// a <see cref="ToldConnection"/> or a <see cref="ToldParticipant"/>.
/// </summary>
internal interface IDebugTold;

/// <summary>A step of a call, as a service manager's <c>Debug</c> tells it.</summary>
internal sealed record ToldCall : IDebugTold
{
    /// <summary>What the call failed with; none for a step that did not fail.</summary>
    public Exception? Error { get; init; }

    /// <summary>The step.</summary>
    public required DebugEvent Event { get; init; }
}

/// <summary>An envelope a router of either side traced.</summary>
internal sealed record ToldEnvelope : IDebugTold
{
    /// <summary>When it was traced, on its router's clock.</summary>
    public required DateTimeOffset At { get; init; }

    /// <summary>Whether it went out or came in.</summary>
    public required DebugDirection Direction { get; init; }

    /// <summary>The envelope, its credential by its scheme alone.</summary>
    public required TracedEnvelope Envelope { get; init; }
}

/// <summary>A connection that opened or closed.</summary>
internal sealed record ToldConnection : IDebugTold
{
    /// <summary>When it did, on its router's clock.</summary>
    public required DateTimeOffset At { get; init; }

    /// <summary>The connection, as its envelopes name it.</summary>
    public required string ConnectionHandle { get; init; }

    /// <summary>Whether it opened.</summary>
    public required bool IsOpen { get; init; }
}

/// <summary>An event of a broker's participant.</summary>
internal sealed record ToldParticipant : IDebugTold
{
    /// <summary>When it was told, on the participant's clock.</summary>
    public required DateTimeOffset At { get; init; }

    /// <summary>The event.</summary>
    public required ParticipantDebugEvent Event { get; init; }
}
