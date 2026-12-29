namespace Bead;

/// <summary>
/// One stop of a broker's participant (spec 15.21): its mark, set as the stop is called, and its two
/// signals, cancelled right after it, its adapter's start under way giving up at the first and each
/// reconnection, its own or a client's, and each connect awaiting its link or its answer ending at
/// the second. Each operation captures the record current at its call and reads that one alone,
/// never its participant's current one, so that what a stop ended is told as that stop's, though a
/// start follows it at once; its participant renews it as its stop settles, never at the next start.
/// </summary>
internal sealed class BrokerStopRecord : IDisposable
{
    // ! never disposed while an operation may hold it: its tokens read once, as it is made, since a
    // disposed source's Token throws
    private readonly CancellationTokenSource _starting = new();
    private readonly Lock _gate = new();
    // what its stop is told to within its call, each with what it throws for it
    private readonly Dictionary<ConnectEnd, Exception> _told = [];
    private bool _isMarked;

    public BrokerStopRecord()
    {
        Starting = _starting.Token;
    }

    /// <summary>Whether its stop came.</summary>
    public bool IsMarked
    {
        get
        {
            // ! under its gate: each end is told before the mark is set, and what an end cancels reads
            // the mark on another thread
            lock (_gate)
            {
                return _isMarked;
            }
        }
    }

    /// <summary>What its adapter's start under way gives up on (spec 15.21).</summary>
    public CancellationToken Starting { get; }

    /// <summary>Marks its stop come, each end it is told to recording it first: every read of the mark from now on finds it recorded.</summary>
    public void Mark()
    {
        lock (_gate)
        {
            foreach (var (end, reason) in _told)
            {
                end.Come(reason);
            }

            _told.Clear();
            _isMarked = true;
        }
    }

    /// <summary>Tells <paramref name="end"/> of its stop within the stop's call, <paramref name="reason"/> what it throws for it; at once where that stop came.</summary>
    public void Tell(ConnectEnd end, Exception reason)
    {
        lock (_gate)
        {
            if (!_isMarked)
            {
                _told.Add(end, reason);

                return;
            }
        }

        end.Come(reason);
    }

    /// <summary>Tells <paramref name="end"/> nothing more: what it is of settled.</summary>
    public void Forget(ConnectEnd end)
    {
        lock (_gate)
        {
            _told.Remove(end);
        }
    }

    /// <summary>Cancels its two signals, its adapter's start's first; once marked, outside any gate, so no callback runs under one.</summary>
    public async Task Cancel()
    {
        await _starting.CancelAsync();
    }

    /// <summary>What its stop is carried as, inside the cancel it makes: the stop of the participant <paramref name="id"/>.</summary>
    public static IOException CauseOf(string id)
    {
        return new IOException($"the participant {id} stopped");
    }

    public void Dispose()
    {
        _starting.Dispose();
    }
}
