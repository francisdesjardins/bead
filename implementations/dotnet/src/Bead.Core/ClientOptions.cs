namespace Bead;

/// <summary>
/// A client's options over a transport given: its router's, the transport keeping its own.
/// </summary>
public sealed record ClientOptions
{
    /// <summary>What its router reads, writes and holds by.</summary>
    public RouterLimits? Limits { get; init; }

    /// <summary>
    /// The credential every call presents by default, which its router keeps as its
    /// <see cref="RouterClient.Credential"/>: a JWT, or an ELSEWHERE with what its transport carries
    /// beside each request; none when not given.
    /// </summary>
    public Credential? Credential { get; init; }

    /// <summary>Gives the access token its connection authenticates with (spec 13.14); none, and it stays anonymous.</summary>
    public Func<AccessTokenAsk, ValueTask<string?>>? AccessToken { get; init; }

    /// <summary>What its router resolves a command presenting a JWT or an ELSEWHERE with, as a server does.</summary>
    public Credentials? Credentials { get; init; }

    /// <summary>
    /// What its router counts its calls and its notifications into, as its own option of that name
    /// says; none counts nothing.
    /// </summary>
    public MetricsRegistry? MetricsRegistry { get; init; }

    /// <summary>
    /// What its router holds untaken of what its server sent, past which it pauses its transport
    /// (spec 15.12), as its own option of that name says: <see cref="IntakeLimits.Default"/> when
    /// none.
    /// </summary>
    public IntakeLimits? Intake { get; init; }
}
