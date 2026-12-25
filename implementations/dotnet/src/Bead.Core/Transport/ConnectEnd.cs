using System.Globalization;

namespace Bead;

/// <summary>
/// The first end of a transport client's connect, whatever the transport (spec 15.15): its token's
/// cancel, its client's dispose or its timeout, recorded once where each arrives. A dispose or a
/// timeout that finds the token already cancelled comes second to it.
/// </summary>
internal sealed class ConnectEnd : IDisposable
{
    /// <summary>What a connect its token ended says, before it goes out or during it.</summary>
    public const string CancelledWords = "the connect was cancelled";

    private const int Cancelled = 1;
    private const int Dropped = 2;
    private const int TimedOut = 3;

    private readonly CancellationToken _given;
    // holds no timer and no wait handle, so it needs no dispose: its callbacks may run after the connect
    private readonly CancellationTokenSource _ending = new();
    private readonly CancellationTokenRegistration _registration;
    private ITimer? _timer;
    private TimeSpan _timeout;
    // what came first; 0, none yet
    private int _first;

    /// <summary>A connect's, whose caller gave <paramref name="given"/>.</summary>
    public ConnectEnd(CancellationToken given)
    {
        _given = given;
        _registration = given.UnsafeRegister(static (end) => { (end as ConnectEnd)?.Come(Cancelled); }, this);
    }

    /// <summary>Cancelled once one of its ends came: what the connect awaits, it awaits under it.</summary>
    public CancellationToken Token
    {
        get { return _ending.Token; }
    }

    /// <summary>Whether one of its ends came.</summary>
    public bool HasCome
    {
        get { return Volatile.Read(ref _first) != 0; }
    }

    /// <summary>Arms its timeout on <paramref name="clock"/>, none when it is infinite.</summary>
    public void Arm(TimeSpan timeout, TimeProvider clock)
    {
        if (timeout == Timeout.InfiniteTimeSpan)
        {
            return;
        }

        _timeout = timeout;

        try
        {
            _timer = clock.CreateTimer(static (end) => { (end as ConnectEnd)?.Come(TimedOut); }, this, timeout, Timeout.InfiniteTimeSpan);
        }
        catch (Exception reason)
        {
            throw new ClockRefusedException(reason);
        }
    }

    /// <summary>Its client's dispose, or its drop, came.</summary>
    public void Disposed()
    {
        Come(Dropped);
    }

    /// <summary>What the connect throws for the end that came first, a dispose worded by <paramref name="disposed"/>.</summary>
    public Exception Failure(Func<string, Exception> disposed)
    {
        return Volatile.Read(ref _first) switch
        {
            Cancelled => new OperationCanceledException(CancelledWords, _given),
            TimedOut => new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"timed out after {_timeout.TotalMilliseconds}ms")),
            _ => disposed("the transport client was disposed as it connected"),
        };
    }

    /// <inheritdoc/>
    public void Dispose()
    {
        _registration.Dispose();
        _timer?.Dispose();
    }

    private void Come(int end)
    {
        if (Interlocked.CompareExchange(ref _first, _given.IsCancellationRequested ? Cancelled : end, 0) != 0)
        {
            return;
        }

        // ! never awaited, its failure observed: a callback of the application's on this token, a
        // handler's, holds neither the dispose nor the cancel, and throws into neither
        LateFailures.Observe(_ending.CancelAsync());
    }
}

/// <summary>
/// A clock that armed no timer, its application's misuse: a reconnection ends at the attempt that
/// met it, since the next would meet it again.
/// </summary>
internal sealed class ClockRefusedException(Exception reason) : InvalidOperationException(reason.Message, reason);
