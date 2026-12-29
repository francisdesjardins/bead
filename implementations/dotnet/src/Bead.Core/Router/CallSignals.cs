namespace Bead;

/// <summary>
/// The tokens of the calls made and not ended: what came first ends a call, its token, its connection's
/// close or its router's dispose (spec 9.1). A close and a dispose each end their calls in a later turn,
/// which would find a token cancelled in between too: what had come first is read as either is made. A
/// dispose marks it here; a close's turns carry it.
/// </summary>
internal sealed class CallSignals
{
    private readonly Lock _gate = new();

    // by connection, so a close reads its own calls alone; and the last set emptied, for the next
    // connection to call, so a call made alone allocates none
    private readonly Dictionary<string, HashSet<CallSignal>> _followed = [];
    private HashSet<CallSignal>? _emptied;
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

            if (!_followed.TryGetValue(connectionHandle, out var calls))
            {
                _followed.Add(connectionHandle, calls = _emptied ?? []);
                _emptied = null;
            }

            calls.Add(signal);
        }

        return signal;
    }

    /// <summary>
    /// The calls to a connection whose token is cancelled by now, null for none: asked as its close is
    /// told, for the turns that end its calls.
    /// </summary>
    public HashSet<CallSignal>? CancelledOn(string connectionHandle)
    {
        HashSet<CallSignal>? cancelled = null;

        lock (_gate)
        {
            foreach (var signal in _followed.GetValueOrDefault(connectionHandle) ?? Enumerable.Empty<CallSignal>())
            {
                if (signal.Token.IsCancellationRequested)
                {
                    (cancelled ??= []).Add(signal);
                }
            }
        }

        return cancelled;
    }

    /// <summary>A dispose's mark: a token not cancelled by now ends no call.</summary>
    public void Mark()
    {
        lock (_gate)
        {
            _isMarked = true;

            foreach (var signal in _followed.Values.SelectMany((calls) =>
            {
                return calls;
            }))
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

        // under the gate: whether its router was disposed before it was cancelled
        internal bool IsOutlived { get; set; }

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

        public void Dispose()
        {
            lock (signals._gate)
            {
                if (signals._followed.TryGetValue(ConnectionHandle, out var calls) && calls.Remove(this) && calls.Count is 0)
                {
                    signals._followed.Remove(ConnectionHandle);
                    signals._emptied = calls;
                }
            }
        }
    }
}
