namespace Bead;

/// <summary>
/// <paramref name="inner"/>, its timers never throwing as they are let go of: what one throws goes to
/// <paramref name="report"/>, and what let go of it carries on (decision 0011). Such a timer may
/// still fire, so its callback checks that it still stands before it acts. A timer may be let go of
/// under a lock, so <paramref name="report"/> posts what it is given.
/// </summary>
internal sealed class GuardedClock(TimeProvider inner, Action<Exception> report) : TimeProvider
{
    /// <inheritdoc/>
    public override TimeZoneInfo LocalTimeZone
    {
        get
        {
            return inner.LocalTimeZone;
        }
    }

    /// <inheritdoc/>
    public override long TimestampFrequency
    {
        get
        {
            return inner.TimestampFrequency;
        }
    }

    /// <inheritdoc/>
    public override long GetTimestamp()
    {
        return inner.GetTimestamp();
    }

    /// <inheritdoc/>
    public override DateTimeOffset GetUtcNow()
    {
        return inner.GetUtcNow();
    }

    /// <inheritdoc/>
    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        return new GuardedTimer(inner.CreateTimer(callback, state, dueTime, period), report);
    }

    private sealed class GuardedTimer(ITimer timer, Action<Exception> report) : ITimer
    {
        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            return timer.Change(dueTime, period);
        }

        public ValueTask DisposeAsync()
        {
            return timer.DisposeAsync();
        }

        public void Dispose()
        {
            try
            {
                timer.Dispose();
            }
            catch (Exception reason)
            {
                report(reason);
            }
        }
    }
}
