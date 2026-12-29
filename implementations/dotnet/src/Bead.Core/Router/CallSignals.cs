namespace Bead;

/// <summary>
/// The tokens of the calls made and not ended: what came first ends a call, its token, its connection's
/// close or its router's dispose (spec 9.1). A close and a dispose each end their calls in a later turn,
/// which would find a token cancelled in between too: what had come first is read as either is made.
/// </summary>
internal sealed class CallSignals
{
    private readonly Lock _gate = new();
    private readonly HashSet<CallSignal> _followed = [];
    private bool _isMarked;

    /// <summary>
    /// Follows the token of a call to a connection until the signal it gives is disposed of, as the call
    /// ends; none for a token that never ends.
    /// </summary>
    public CallSignal? Follow(string connectionHandle, CancellationToken token)
    {
        if (!token.CanBeCanceled)
        {
            return null;
        }

        var signal = new CallSignal(this, token) { ConnectionHandle = connectionHandle };

        lock (_gate)
        {
            // a dispose on another thread may have marked since the call read its router's
            signal.IsOutlived = _isMarked && !token.IsCancellationRequested;
            _followed.Add(signal);
        }

        return signal;
    }

    /// <summary>
    /// Notes each token cancelled by now, as its connection closes. ! It says nothing of the others: a
    /// call made by now may go on a client's next connection, where its token still ends it.
    /// </summary>
    public void Closed(string connectionHandle)
    {
        lock (_gate)
        {
            foreach (var signal in _followed)
            {
                signal.IsAheadOfClose |= signal.ConnectionHandle == connectionHandle && signal.Token.IsCancellationRequested;
            }
        }
    }

    /// <summary>A dispose's mark: a token not cancelled by now ends no call.</summary>
    public void Mark()
    {
        lock (_gate)
        {
            _isMarked = true;

            foreach (var signal in _followed)
            {
                // ! the first mark stands: a later dispose finds a token cancelled since
                signal.IsOutlived |= !signal.Token.IsCancellationRequested;
            }
        }
    }

    /// <summary>One call's token, its call under way or to come.</summary>
    internal sealed class CallSignal(CallSignals signals, CancellationToken token) : IDisposable
    {
        public CancellationToken Token { get; } = token;

        internal required string ConnectionHandle { get; init; }

        // under the gate: whether its router was disposed before it was cancelled, and whether it was
        // cancelled as its connection closed
        internal bool IsOutlived { get; set; }

        internal bool IsAheadOfClose { get; set; }

        /// <summary>Whether it was cancelled, its router not disposed by then.</summary>
        public bool HasCancelled
        {
            get
            {
                lock (signals._gate)
                {
                    return Token.IsCancellationRequested && !IsOutlived;
                }
            }
        }

        /// <summary>Whether it had been cancelled as its connection closed.</summary>
        public bool HadCancelled
        {
            get
            {
                lock (signals._gate)
                {
                    return IsAheadOfClose;
                }
            }
        }

        public void Dispose()
        {
            lock (signals._gate)
            {
                signals._followed.Remove(this);
            }
        }
    }
}
