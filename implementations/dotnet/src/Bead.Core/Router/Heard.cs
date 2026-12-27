namespace Bead;

/// <summary>What a server heard of a message, which its router reads in the turn that takes it.</summary>
internal readonly record struct Heard
{
    /// <summary>The session of its connection as the message came, a <c>Session&lt;TData&gt;</c>; none when it had none.</summary>
    public object? Session { get; init; }

    /// <summary>How long that session lasts; none when its connection had none.</summary>
    public SessionLife? Life { get; init; }

    /// <summary>The place its session's activity is told at; none when no listener hears it, or when one another thread has still to tell took it in.</summary>
    public Telling? Telling { get; init; }

    /// <summary>What holds what that turn defers; none when <see cref="Telling"/> is none.</summary>
    public Held? Held { get; init; }

    /// <summary>What runs once the job that takes it returned or threw: the release of its intake's count.</summary>
    public Action? Taken { get; init; }
}
