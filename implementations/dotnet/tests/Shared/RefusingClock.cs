namespace Bead.Tests;

/// <summary>
/// A clock around another, whose timers of one duration it refuses while told to, and which lists
/// the timers it armed that nothing stopped.
/// </summary>
internal sealed class RefusingClock(TimeProvider clock) : TimeProvider
{
    private readonly Lock _gate = new();
    private readonly List<Armed> _armed = [];
    private TimeSpan? _refused;

    /// <summary>What it throws at a timer it refuses.</summary>
    public InvalidOperationException Refusal { get; } = new("the clock refuses this timer");

    /// <summary>The duration of the timers it refuses; none, it refuses nothing.</summary>
    public TimeSpan? Refused
    {
        get
        {
            lock (_gate)
            {
                return _refused;
            }
        }

        set
        {
            lock (_gate)
            {
                _refused = value;
            }
        }
    }

    /// <summary>The duration of each timer armed on it and not stopped, in the order they were armed.</summary>
    public IReadOnlyList<TimeSpan> Running
    {
        get
        {
            lock (_gate)
            {
                return [.. _armed.Select((armed) =>
                {
                    return armed.Due;
                })];
            }
        }
    }

    public override DateTimeOffset GetUtcNow()
    {
        return clock.GetUtcNow();
    }

    public override long GetTimestamp()
    {
        return clock.GetTimestamp();
    }

    public override long TimestampFrequency
    {
        get
        {
            return clock.TimestampFrequency;
        }
    }

    public override TimeZoneInfo LocalTimeZone
    {
        get
        {
            return clock.LocalTimeZone;
        }
    }

    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        lock (_gate)
        {
            if (dueTime == _refused)
            {
                throw Refusal;
            }
        }

        var armed = new Armed(this, clock.CreateTimer(callback, state, dueTime, period), dueTime);

        lock (_gate)
        {
            _armed.Add(armed);
        }

        return armed;
    }

    private void Stopped(Armed armed)
    {
        lock (_gate)
        {
            _armed.Remove(armed);
        }
    }

    private sealed class Armed(RefusingClock owner, ITimer timer, TimeSpan due) : ITimer
    {
        public TimeSpan Due
        {
            get
            {
                return due;
            }
        }

        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            return timer.Change(dueTime, period);
        }

        public void Dispose()
        {
            owner.Stopped(this);
            timer.Dispose();
        }

        public ValueTask DisposeAsync()
        {
            owner.Stopped(this);

            return timer.DisposeAsync();
        }
    }
}
