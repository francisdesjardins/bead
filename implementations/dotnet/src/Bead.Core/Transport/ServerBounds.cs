using System.Globalization;
using System.Runtime.CompilerServices;

namespace Bead;

/// <summary>
/// What every server's transport bounds alike (spec 15.12): its defaults, the counts it is given,
/// held as it is built, and the pace it holds what waits for a socket to.
/// </summary>
internal static class ServerBounds
{
    /// <summary>
    /// The slowest, by default, a socket may take what waits for it once its grace passed: 240
    /// bytes a second, Kestrel's <c>MinResponseDataRate</c>.
    /// </summary>
    public const int MinimumSendBytesPerSecond = 240;

    /// <summary>The slowest, by default, a request's body may come once its grace passed: 240 bytes a second, Kestrel's <c>MinRequestBodyDataRate</c>.</summary>
    public const int MinimumBodyBytesPerSecond = 240;

    /// <summary>The bytes, by default, a WebSocket server holds of messages partway, across its connections: 256 MiB.</summary>
    public const long MessageBytesBudget = 268_435_456;

    /// <summary>
    /// What Kestrel's socket transport reads of a WebSocket server's connection at most below its
    /// gate, <c>MaxReadBufferSize</c>: 65,536 bytes, a paused connection's peer then paced by its TCP
    /// window (spec 15.12).
    /// </summary>
    public const int SocketReadBufferBytes = 65_536;

    /// <summary>
    /// What a WebSocket connection's gate reads of its socket's stream at once, into a buffer of its
    /// own, its meter charging all that read brought (spec 15.12): 65,536 bytes.
    /// </summary>
    public const int GateReadBytes = 65_536;

    /// <summary>The least time, by default, an envelope is given to be taken by its socket.</summary>
    public static readonly TimeSpan SendGracePeriod = TimeSpan.FromSeconds(5);

    /// <summary>How long, by default, a body comes before its rate is held.</summary>
    public static readonly TimeSpan BodyGracePeriod = TimeSpan.FromSeconds(5);

    /// <summary>How long, by default, a request's head may take to come whole.</summary>
    public static readonly TimeSpan HeadersTimeout = TimeSpan.FromSeconds(30);

    /// <summary>
    /// How long a socket closed in stages reads on and drops what still comes once its answer is
    /// written, unless its client closes first: 2 seconds, as Apache httpd lingers (RFC 9112 §9.6).
    /// </summary>
    public static readonly TimeSpan Linger = TimeSpan.FromSeconds(2);

    /// <summary>How often what waits for a socket is judged against its deadline.</summary>
    public static readonly TimeSpan Check = TimeSpan.FromSeconds(1);

    /// <summary>
    /// <paramref name="count"/> held: a whole number above 0; any other is an
    /// <see cref="ArgumentOutOfRangeException"/> naming its option.
    /// </summary>
    public static long AssertCount((string Name, long Value) count)
    {
        if (count.Value < 1)
        {
            throw new ArgumentOutOfRangeException(count.Name, string.Create(CultureInfo.InvariantCulture, $"{count.Name} is a whole number above 0, not {count.Value}"));
        }

        return count.Value;
    }

    /// <summary>
    /// <paramref name="count"/> held where 0 holds none: a whole number from 0; any other is an
    /// <see cref="ArgumentOutOfRangeException"/> naming its option.
    /// </summary>
    public static long AssertCountOrNone((string Name, long Value) count)
    {
        if (count.Value < 0)
        {
            throw new ArgumentOutOfRangeException(count.Name, string.Create(CultureInfo.InvariantCulture, $"{count.Name} is a whole number, not {count.Value}"));
        }

        return count.Value;
    }

    /// <summary>
    /// What a peer that keeps every rule can be owed at once on a connection under
    /// <paramref name="limits"/>, judged ones (spec 12.2, 15.12): the answers to the calls it has
    /// answered, each of a chunk, the server's own commands to it, as many, the transfers it
    /// receives, each a window, and two envelopes of the server's own besides, as an HTTP outbox
    /// holds, at most 2⁵³ − 1.
    /// </summary>
    public static long UnsentBytesOf(RouterLimits limits)
    {
        // ! limits never judged can wrap the sum: a count under zero, or past its range, gives a
        // bound of no meaning
        return Math.Min((2L * limits.MaximumAnsweringCalls * limits.ChunkBytes) + ((long)limits.MaximumTransfers * limits.WindowBytes) + (2L * limits.MaximumEnvelopeBytes), 9_007_199_254_740_991L);
    }

    /// <summary>
    /// A connection dropped behind a bound, as its server reports it through its <c>Error</c> (spec
    /// 15.1, 15.12): its handle, then <paramref name="why"/>, which names the bound in the spec's
    /// spelling and its value; its I/O cut short.
    /// </summary>
    public static IOException DroppedOf(string connectionHandle, string why)
    {
        return new IOException($"{connectionHandle} is dropped: {why}");
    }

    /// <summary>
    /// Why a connection whose socket held what waits for it past its deadline is dropped, naming the
    /// pace's bounds in the spec's spelling and their values (spec 15.12).
    /// </summary>
    public static string LateOf((int MinimumSendBytesPerSecond, TimeSpan SendGracePeriod) pace)
    {
        return string.Create(
            CultureInfo.InvariantCulture,
            $"what waits for its socket was not taken by its deadline, at minimumSendBytesPerSecond {pace.MinimumSendBytesPerSecond} past sendGracePeriod {(long)pace.SendGracePeriod.TotalMilliseconds} ms");
    }
}

/// <summary>What a socket's pace is held to: the slowest it may take what waits, past a grace, on a clock.</summary>
internal sealed record SendPaceOptions
{
    /// <summary>The slowest, in bytes a second, a socket may take what waits for it; 0 holds none.</summary>
    public required int MinimumSendBytesPerSecond { get; init; }

    /// <summary>The least time an envelope is given to be taken.</summary>
    public required TimeSpan SendGracePeriod { get; init; }

    /// <summary>
    /// What it is judged on: the platform's clock its server holds, whatever clock the server is
    /// given, since it bounds what the platform's socket does (decision 0011).
    /// </summary>
#pragma warning disable RS0030 // the unit's default, for a server that holds no platform's clock
    public TimeProvider Clock { get; init; } = TimeProvider.System;
#pragma warning restore RS0030

    /// <summary>The answers its socket carries beside what it judges, over HTTP; none otherwise.</summary>
    public SendQueue? Queue { get; init; }
}

/// <summary>
/// The answers one socket carries at once, as an HTTP/2 session does, in the order it was handed
/// them: the time one waits behind another counts against that other alone (spec 15.12), as
/// Kestrel holds a session's responses to one <c>MinResponseDataRate</c>.
/// </summary>
internal sealed class SendQueue
{
    // ! by the connection itself, never in its items: Kestrel makes those at their first read, without
    // a lock, so two streams that ask at once may each be given items of their own
    private static readonly ConditionalWeakTable<object, SendQueue> Queues = [];

    private readonly Lock _gate = new();
    private readonly SortedSet<long> _waiting = [];
    private long _last;

    /// <summary>The queue of a connection, one for as long as it lives, made by the first who asks.</summary>
    public static SendQueue Of(object connection)
    {
        return Queues.GetValue(connection, (_) =>
        {
            return new SendQueue();
        });
    }

    /// <summary>An answer handed to the socket: its place, behind each that waits still.</summary>
    public long Enter()
    {
        lock (_gate)
        {
            _last += 1;
            _waiting.Add(_last);

            return _last;
        }
    }

    /// <summary>The answer of a place waits no more.</summary>
    public void Leave(long place)
    {
        lock (_gate)
        {
            _waiting.Remove(place);
        }
    }

    /// <summary>Whether an answer handed before that of a place still waits.</summary>
    public bool IsBehind(long place)
    {
        lock (_gate)
        {
            return _waiting.Count > 0 && _waiting.Min < place;
        }
    }
}

/// <summary>
/// Holds what waits for one socket to a pace, as Kestrel holds a response to its
/// <c>MinResponseDataRate</c> (spec 15.12): each envelope of <i>S</i> bytes handed moves the deadline
/// to the later of now plus the longer of the grace and <i>S</i> at the rate, and the deadline
/// before plus that time. While what it is told waits is more than none, it is judged each second,
/// and it hears, once, that what waits is past its deadline; nothing waiting, no deadline runs. The
/// time it waits behind another of its queue moves its deadline as much. A rate of 0 holds none.
/// </summary>
internal sealed class SendPace
{
    private readonly (Action Late, Func<long> Unsent) _hooks;
    private readonly SendPaceOptions _options;
    private readonly Lock _gate = new();
    // the envelopes handed so far: one handed as a tick read that nothing waits keeps its check
    private long _handed;
    private long? _deadline;
    private long _judged;
    private long? _place;
    private bool _isBehind;
    private ITimer? _timer;
    // the drop it began, settled once its late hook returned
    private TaskCompletionSource? _dropping;

    /// <summary>A pace that hears <c>Late</c> once what <c>Unsent</c> says waits is past its deadline.</summary>
    public SendPace((Action Late, Func<long> Unsent) hooks, SendPaceOptions options)
    {
        _hooks = hooks;
        _options = options;
    }

    /// <summary>An envelope of <paramref name="bytes"/> handed to the socket: its deadline moved, its check armed.</summary>
    public void Hand(int bytes)
    {
        var bytesPerSecond = _options.MinimumSendBytesPerSecond;

        if (bytesPerSecond == 0)
        {
            return;
        }

        var clock = _options.Clock;
        var takes = TimeSpan.FromMilliseconds(bytes * 1_000d / bytesPerSecond);
        var now = clock.GetTimestamp();
        var earliest = Later(now, takes > _options.SendGracePeriod ? takes : _options.SendGracePeriod);

        lock (_gate)
        {
            _handed += 1;
            _deadline = _deadline is { } before ? Math.Max(earliest, Later(before, takes)) : earliest;

            if (_timer is null)
            {
                _judged = now;
                _place = _options.Queue?.Enter();
                _isBehind = IsBehind();
            }

            _timer ??= clock.CreateTimer(
                (_) =>
                {
                    Judge();
                },
                null,
                ServerBounds.Check,
                ServerBounds.Check);
        }
    }

    /// <summary>
    /// What still waits is late now, lost with another's; nothing where none waits, or nothing is
    /// judged.
    /// </summary>
    public void Lose()
    {
        if (_hooks.Unsent() > 0)
        {
            Drop();
        }
    }

    /// <summary>Nothing more is judged: the socket is gone, or done.</summary>
    public void Stop()
    {
        lock (_gate)
        {
            _timer?.Dispose();
            _timer = null;
            _deadline = null;

            if (_place is { } place)
            {
                _options.Queue?.Leave(place);
                _place = null;
            }
        }
    }

    /// <summary>
    /// Stops it, and settles once the drop it began, if any, is done: what that drop touches, a request
    /// say, lives until then.
    /// </summary>
    public Task End()
    {
        Stop();

        lock (_gate)
        {
            return _dropping?.Task ?? Task.CompletedTask;
        }
    }

    // whether another of its queue waits before it, under its lock
    private bool IsBehind()
    {
        return _place is { } place && _options.Queue is { } queue && queue.IsBehind(place);
    }

    // a timestamp of the pace's clock, a span later
    private long Later(long timestamp, TimeSpan later)
    {
        return timestamp + (long)(later.TotalSeconds * _options.Clock.TimestampFrequency);
    }

    // each second while it runs: nothing waiting, it stops; what waits past its deadline is late
    private void Judge()
    {
        long handed;

        lock (_gate)
        {
            handed = _handed;
        }

        // ! never read under its lock: a WebSocket's connection takes one of its own to tell
        if (_hooks.Unsent() == 0)
        {
            lock (_gate)
            {
                if (_handed == handed)
                {
                    Stop();
                }
            }

            return;
        }

        var isLate = false;

        lock (_gate)
        {
            var now = _options.Clock.GetTimestamp();

            // * the time since it was last judged is not its own where it waited behind another, the
            // second in which that other ended included
            if (_isBehind)
            {
                _deadline += now - _judged;
            }

            _judged = now;
            _isBehind = IsBehind();

            isLate = _deadline is { } deadline && now > deadline;
        }

        if (isLate)
        {
            Drop();
        }
    }

    // what waits dropped, once, whether its deadline or another's loss says so
    private void Drop()
    {
        TaskCompletionSource dropping;

        lock (_gate)
        {
            // ! its deadline goes under this lock: a timer's ticks overlap where one is held up, and the
            // next would begin a second drop
            if (_deadline is null)
            {
                return;
            }

            _deadline = null;
            _dropping = dropping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        Stop();

        try
        {
            _hooks.Late();
        }
        finally
        {
            dropping.SetResult();
        }
    }
}
