namespace Bead;

/// <summary>
/// The tokens of the calls whose turn has not come, beside their router's dispose: one cancelled once
/// that dispose was made leaves its call to it (spec 9.1).
/// </summary>
internal sealed class CallSignals
{
    private readonly Lock _gate = new();
    private readonly HashSet<CallSignal> _waiting = [];
    private bool _isMarked;

    /// <summary>Follows a call's token up to its turn; none for one that never ends.</summary>
    public CallSignal? Follow(CancellationToken token)
    {
        if (!token.CanBeCanceled)
        {
            return null;
        }

        var signal = new CallSignal(token);

        lock (_gate)
        {
            // a dispose on another thread may have marked since the call read its router's
            signal.IsOutlived = _isMarked && !token.IsCancellationRequested;
            _waiting.Add(signal);
        }

        return signal;
    }

    /// <summary>A dispose's mark: a token not cancelled by now ends no call that waits for its turn.</summary>
    public void Mark()
    {
        lock (_gate)
        {
            _isMarked = true;

            foreach (var signal in _waiting)
            {
                // ! the first mark stands: a later dispose finds a token cancelled since
                signal.IsOutlived |= !signal.Token.IsCancellationRequested;
            }
        }
    }

    /// <summary>What is left of a call's token in its turn, asked once.</summary>
    public CancellationToken LeftOf(CallSignal signal)
    {
        lock (_gate)
        {
            _waiting.Remove(signal);

            return signal.IsOutlived ? CancellationToken.None : signal.Token;
        }
    }
}

/// <summary>A call's token, and whether its router was disposed before it was cancelled.</summary>
internal sealed class CallSignal(CancellationToken token)
{
    public CancellationToken Token { get; } = token;

    public bool IsOutlived { get; set; }
}
