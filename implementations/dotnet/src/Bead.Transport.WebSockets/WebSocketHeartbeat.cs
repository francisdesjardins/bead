using System.Diagnostics.CodeAnalysis;

namespace Bead.Transport.WebSockets;

/// <summary>One WebSocket connection's ping and its echo deadline (spec 15.3).</summary>
[SuppressMessage("Design", "CA1001:Types that own disposable fields should be disposable", Justification = "Stop disposes the timer when the connection closes")]
internal sealed class WebSocketHeartbeat
{
    private readonly Lock _gate = new();
    private readonly TimeSpan _span;
    private readonly Hooks _hooks;
    private readonly ITimer _timer;
    private long _heard;
    private long? _pinged;
    private ulong _count;
    private bool _isStopped;

    public WebSocketHeartbeat(TimeSpan span, Hooks hooks)
    {
        _span = span;
        _hooks = hooks;
        _heard = hooks.Clock.GetTimestamp();
        _timer = hooks.Clock.CreateTimer(Beat, null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        _timer.Change(span, Timeout.InfiniteTimeSpan);
    }

    /// <summary>Counts a read, starting the echo's wait again if it brought part of a message.</summary>
    public void Heard(bool hasMessage)
    {
        lock (_gate)
        {
            _heard = _hooks.Clock.GetTimestamp();
            if (hasMessage && _pinged is not null)
            {
                _pinged = _heard;
            }
        }
    }

    /// <summary>Accepts the outstanding ping's count alone.</summary>
    public void Answer(ulong count)
    {
        lock (_gate)
        {
            if (_pinged is not null && count == _count)
            {
                _heard = _hooks.Clock.GetTimestamp();
                _pinged = null;
            }
        }
    }

    public bool IsOpen()
    {
        return _hooks.IsOpen();
    }

    public void Stop()
    {
        lock (_gate)
        {
            _isStopped = true;
            _timer.Dispose();
        }
    }

    private void Beat(object? _)
    {
        ulong count;
        lock (_gate)
        {
            if (_isStopped || !_hooks.IsOpen())
            {
                return;
            }

            var now = _hooks.Clock.GetTimestamp();
            var left = _span - _hooks.Clock.GetElapsedTime(_pinged ?? _heard, now);
            if (left > TimeSpan.Zero)
            {
                _timer.Change(left, Timeout.InfiniteTimeSpan);
                return;
            }

            if (_pinged is not null)
            {
                _isStopped = true;
                count = 0;
            }
            else
            {
                count = ++_count;
                _pinged = now;
                _timer.Change(_span, Timeout.InfiniteTimeSpan);
            }
        }

        if (count == 0)
        {
            _hooks.Drop();
        }
        else
        {
            _hooks.Ping(count);
        }
    }

    internal sealed record Hooks
    {
        public required TimeProvider Clock { get; init; }

        public required Func<bool> IsOpen { get; init; }

        public required Action<ulong> Ping { get; init; }

        public required Action Drop { get; init; }
    }
}
