namespace Bead.Tests;

/// <summary>
/// A clock around another, which tells the test of each timer as it is asked for one, before it arms
/// it, and as one is let go of, each time by its duration: what a test does there happens in the
/// step of the code under test that asked, or let go.
/// </summary>
internal sealed class HookedClock(TimeProvider clock) : TimeProvider
{
    /// <summary>Called as a timer is asked for; what it throws, the clock throws.</summary>
    public Action<TimeSpan>? Asked { get; set; }

    /// <summary>Called as a timer is let go of.</summary>
    public Action<TimeSpan>? LetGo { get; set; }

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

    public override DateTimeOffset GetUtcNow()
    {
        return clock.GetUtcNow();
    }

    public override long GetTimestamp()
    {
        return clock.GetTimestamp();
    }

    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        Asked?.Invoke(dueTime);

        return new Hooked(clock.CreateTimer(callback, state, dueTime, period), () =>
        {
            LetGo?.Invoke(dueTime);
        });
    }

    private sealed class Hooked(ITimer timer, Action letGo) : ITimer
    {
        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            return timer.Change(dueTime, period);
        }

        public void Dispose()
        {
            timer.Dispose();
            letGo();
        }

        public async ValueTask DisposeAsync()
        {
            await timer.DisposeAsync();
            letGo();
        }
    }
}
