using System.Diagnostics.CodeAnalysis;
using System.Text.Json.Nodes;

namespace Bead.Transport.WebSockets;

/// <summary>What a pull gives.</summary>
internal sealed record PulledRecords
{
    /// <summary>The records let go since the pull before, past what a watch holds.</summary>
    public required int Dropped { get; init; }

    /// <summary>The records, the oldest first.</summary>
    public required IReadOnlyList<JsonObject> Records { get; init; }

    /// <summary>The watch's number, which another watch of the same connection does not take.</summary>
    public required int Watch { get; init; }
}

/// <summary>
/// What a debugging point holds for the tools that read it (debugging 14.9, 14.10; decision 0065):
/// one watch a connection, bounded, which listens to the sources from its first pull until no pull
/// comes. It knows no server and no token.
/// </summary>
internal sealed class DebugWatches(DebugSources sources, TimeProvider clock)
{
    // constants

    /// <summary>The records a watch holds between two pulls.</summary>
    public const int HeldRecords = 5_000;

    /// <summary>The records a pull gives at most.</summary>
    public const int PulledAtOnce = 1_000;

    /// <summary>The watches a point holds at once.</summary>
    public const int Held = 4;

    /// <summary>How long a watch no pull reads goes on, waited in two halves.</summary>
    public static readonly TimeSpan Lapse = TimeSpan.FromSeconds(10);

    // ! taken before the sources' own lock, which is taken before a watch's: a source's event takes
    // its watch's alone, in whichever lock its router holds
    private readonly Lock _gate = new();
    private readonly Dictionary<string, DebugWatch> _watches = new(StringComparer.Ordinal);
    private int _last;

    /// <summary>
    /// What a connection's watch held since its last pull, the oldest first; its first pull starts
    /// the watch. None when it would start one past those a point holds.
    /// </summary>
    public PulledRecords? Pull(string connection)
    {
        lock (_gate)
        {
            if (!_watches.TryGetValue(connection, out var watch))
            {
                if (_watches.Count >= Held)
                {
                    return null;
                }

                _last += 1;
                watch = new DebugWatch(_last);
                _watches.Add(connection, watch);
                watch.Follow(sources);
            }

            watch.LapseAfter(clock.CreateTimer(
                (armed) =>
                {
                    EndLapsed(connection, armed);
                },
                watch.NextArming(),
                Lapse / 2,
                Timeout.InfiniteTimeSpan));

            return watch.Take();
        }
    }

    /// <summary>Ends a connection's watch, when it has one.</summary>
    public void End(string connection)
    {
        lock (_gate)
        {
            if (_watches.Remove(connection, out var watch))
            {
                watch.Dispose();
            }
        }
    }

    // ! a lapse that comes as a pull does finds the watch armed anew, and leaves it
    private void EndLapsed(string connection, object? armed)
    {
        lock (_gate)
        {
            if (_watches.TryGetValue(connection, out var watch) && ReferenceEquals(watch.Arming, armed)
                && !watch.GoesOn())
            {
                End(connection);
            }
        }
    }

    private sealed class DebugWatch(int number) : IDebugSourcesListener, IDisposable
    {
        private readonly Lock _gate = new();
        private readonly Queue<JsonObject> _held = [];

        // what stops listening to each source, by its number; the sources' lock holds it
        private readonly Dictionary<int, IDisposable> _stops = [];
        private int _dropped;
        private ITimer? _lapse;
        private bool _isHalfway;
        private IDisposable? _following;

        // what the lapse under way was armed with
        public object? Arming { get; private set; }

        public object NextArming()
        {
            Arming = new object();
            _isHalfway = false;

            return Arming;
        }

        public void LapseAfter(ITimer lapse)
        {
            _lapse?.Dispose();
            _lapse = lapse;
        }

        // ! in two halves: a process held at a breakpoint goes on with its timer due, maybe before it
        // reads the pull that came meanwhile, and the second half leaves that pull its time
        public bool GoesOn()
        {
            if (_isHalfway || _lapse is null)
            {
                return false;
            }

            _isHalfway = true;

            return _lapse.Change(Lapse / 2, Timeout.InfiniteTimeSpan);
        }

        public void Follow(DebugSources sources)
        {
            _following = sources.Follow(this);
        }

        public PulledRecords Take()
        {
            lock (_gate)
            {
                var records = new List<JsonObject>(Math.Min(_held.Count, PulledAtOnce));

                while (records.Count < PulledAtOnce && _held.TryDequeue(out var record))
                {
                    records.Add(record);
                }

                var dropped = _dropped;

                _dropped = 0;

                return new PulledRecords { Dropped = dropped, Records = records, Watch = number };
            }
        }

        public void Registered(RegisteredSource registered)
        {
            _stops.Add(registered.Id, registered.Source.Watch((told) =>
            {
                Hold(registered.Id, told);
            }));
        }

        public void Withdrawn(int id)
        {
            if (_stops.Remove(id, out var stop))
            {
                stop.Dispose();
            }
        }

        public void Dispose()
        {
            _lapse?.Dispose();
            _following?.Dispose();

            foreach (var stop in _stops.Values)
            {
                stop.Dispose();
            }

            _stops.Clear();
        }

        // ! this runs in the router's turn: a record that cannot be made, for an error whose message
        // throws, is counted and never thrown into the call it tells
        [SuppressMessage(
            "Design",
            "CA1031:Do not catch general exception types",
            Justification = "a record that cannot be made is counted, and throws nothing into the call it tells")]
        private void Hold(int source, IDebugTold told)
        {
            JsonObject? record = null;

            if (HasRoom())
            {
                try
                {
                    record = DebugRecords.Of(source, told);
                }
                catch (Exception)
                {
                    // counted below
                }
            }

            lock (_gate)
            {
                if (record is null || _held.Count >= HeldRecords)
                {
                    _dropped += 1;
                }
                else
                {
                    _held.Enqueue(record);
                }
            }
        }

        private bool HasRoom()
        {
            lock (_gate)
            {
                return _held.Count < HeldRecords;
            }
        }
    }
}
