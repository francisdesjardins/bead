using System.Diagnostics;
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

    private readonly CancellationToken _given;
    private readonly Func<string, Exception> _worded;
    // holds no timer and no wait handle, so it needs no dispose: its callbacks may run after the connect
    private readonly CancellationTokenSource _ending = new();
    private readonly CancellationTokenRegistration _registration;
    private ITimer? _timer;
    private TimeSpan _timeout;
    // what the connect throws for what came first; none yet
    private Exception? _first;

    /// <summary>A connect's, its dispose worded by <paramref name="worded"/>, whose caller gave <paramref name="given"/>.</summary>
    public ConnectEnd(Func<string, Exception> worded, CancellationToken given)
    {
        _given = given;
        _worded = worded;
        _registration = given.UnsafeRegister(static (end) => { (end as ConnectEnd)?.Cancelled(); }, this);
    }

    /// <summary>Cancelled once one of its ends came: what the connect awaits, it awaits under it.</summary>
    public CancellationToken Token
    {
        get { return _ending.Token; }
    }

    /// <summary>Whether one of its ends came.</summary>
    public bool HasCome
    {
        // * a cancel is read on its token, whatever its callback has done yet
        get { return Volatile.Read(ref _first) is not null || _given.IsCancellationRequested; }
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
            _timer = clock.CreateTimer(static (end) => { (end as ConnectEnd)?.TimedOut(); }, this, timeout, Timeout.InfiniteTimeSpan);
        }
        catch (Exception reason)
        {
            throw new ClockRefusedException(reason);
        }
    }

    /// <summary>Its client's dispose, or its drop, came.</summary>
    public void Disposed()
    {
        Come(_worded("the transport client was disposed as it connected"));
    }

    /// <summary>What the connect throws: for the end that came first, its client's dispose where none is recorded yet.</summary>
    public Exception Failure
    {
        get
        {
            Disposed();

            return Volatile.Read(ref _first) ?? throw new UnreachableException();
        }
    }

    /// <summary>An end came, which the connect throws <paramref name="end"/> for unless another came before it.</summary>
    public void Come(Exception end)
    {
        var first = _given.IsCancellationRequested ? new OperationCanceledException(CancelledWords, _given) : end;

        if (Interlocked.CompareExchange(ref _first, first, null) is not null)
        {
            return;
        }

        // ! never awaited, its failure observed: a callback of the application's on this token, a
        // handler's, holds neither the dispose nor the cancel, and throws into neither
        LateFailures.Observe(_ending.CancelAsync());
    }

    /// <inheritdoc/>
    public void Dispose()
    {
        _registration.Dispose();
        _timer?.Dispose();
    }

    private void Cancelled()
    {
        Come(new OperationCanceledException(CancelledWords, _given));
    }

    private void TimedOut()
    {
        Come(new TimeoutException(string.Create(CultureInfo.InvariantCulture, $"timed out after {_timeout.TotalMilliseconds}ms")));
    }
}

/// <summary>
/// A clock that armed no timer, its application's misuse: a reconnection ends at the attempt that
/// met it, since the next would meet it again.
/// </summary>
internal sealed class ClockRefusedException(Exception reason) : InvalidOperationException(reason.Message, reason);
