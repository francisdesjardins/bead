namespace Bead;

/// <summary>
/// How long a connection's session lasts, which each call that runs in it reads as it is answered
/// (spec 13.6). Ended on any thread, under its manager's gate; read on its router's scheduler.
/// </summary>
internal sealed class SessionLife
{
    private volatile bool _isEnded;

    /// <summary>Whether its session ended; one stored anew under another token goes on.</summary>
    public bool IsEnded
    {
        get
        {
            return _isEnded;
        }
    }

    /// <summary>Its session ended.</summary>
    public void End()
    {
        _isEnded = true;
    }
}
