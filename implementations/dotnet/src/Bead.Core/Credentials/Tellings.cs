namespace Bead;

/// <summary>
/// What each connection's events wait in, one line a connection: an event is told to every listener
/// before the next, whatever thread raised it. A thread tells what it raised, and the rest of the line
/// is told elsewhere: no thread waits for another's listener, nor tells for it.
/// </summary>
/// <param name="elsewhere">Where the rest of a line is told, never on the thread that asks.</param>
internal sealed class Tellings(Action<Action> elsewhere)
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, Line> _lines = [];

    /// <summary>
    /// A place behind what a connection has still to tell, taken under the sessions' lock so the
    /// order is that of the changes.
    /// </summary>
    // ! each is opened, in a finally: one that is not holds every event of its connection behind it
    public Telling Reserve(string connectionHandle, Action? tell)
    {
        var telling = new Telling(connectionHandle, tell);

        lock (_gate)
        {
            if (!_lines.TryGetValue(connectionHandle, out var line))
            {
                _lines[connectionHandle] = line = new Line();
            }

            line.Waiting.Enqueue(telling);
            line.Last = telling;
        }

        return telling;
    }

    /// <summary>
    /// Has a place that another thread has still to tell, opened and the last of its line, tell
    /// <paramref name="tell"/> instead; false otherwise. A thread that tells the line itself adds a
    /// place, as it does alone.
    /// </summary>
    public bool Retell(Telling telling, Action tell)
    {
        lock (_gate)
        {
            if (telling.IsBegun
                || telling.Opener is null
                || !_lines.TryGetValue(telling.ConnectionHandle, out var line)
                || line.Teller == Environment.CurrentManagedThreadId
                || !ReferenceEquals(line.Last, telling))
            {
                return false;
            }

            telling.Tell = tell;
            telling.Context = ExecutionContext.Capture();

            return true;
        }
    }

    /// <summary>
    /// Whether an event of a connection is being told, or waits: one that happens now is told later, to
    /// the listeners it has then.
    /// </summary>
    public bool IsWaiting(string connectionHandle)
    {
        lock (_gate)
        {
            return _lines.ContainsKey(connectionHandle);
        }
    }

    /// <summary>
    /// Settles once half of <paramref name="most"/> places of a connection are left to tell; none when
    /// no more than <paramref name="most"/> wait, unless somebody waits for that half already.
    /// </summary>
    // ! what comes meanwhile waits with those: passing them, it could keep the line past its half for good
    public Task? ShortOf(string connectionHandle, int most)
    {
        lock (_gate)
        {
            if (!_lines.TryGetValue(connectionHandle, out var line) || (line.Shortened is null && line.Waiting.Count <= most))
            {
                return null;
            }

            line.Shortened ??= (new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously), most / 2);

            return line.Shortened.Value.Reached.Task;
        }
    }

    /// <summary>
    /// Lets a place be told: here when it is at the head, with what this thread raises meanwhile, or
    /// else by the thread that tells its connection's events. It returns at once in that case.
    /// </summary>
    public void Open(Telling telling)
    {
        lock (_gate)
        {
            telling.Opener = Environment.CurrentManagedThreadId;

            var line = _lines[telling.ConnectionHandle];

            if (line.IsTelling || !ReferenceEquals(line.Waiting.Peek(), telling))
            {
                return;
            }

            // ! taken under the lock that found it at the head: let go of between the two, another
            // thread would tell it, and this one come back before its listeners were called
            line.IsTelling = true;
        }

        Tell(telling, isElsewhere: false);
    }

    // from the head, whose line this thread has taken
    private void Tell(Telling first, bool isElsewhere)
    {
        var opener = first.Opener;

        for (var next = first; next is not null; next = After(next))
        {
            if (!isElsewhere && next.Opener != opener)
            {
                var left = next;

                elsewhere(() =>
                {
                    Tell(left, isElsewhere: true);
                });

                return;
            }

            var tell = Begin(next);

            // ! a listener reads its own caller's ambient context, a trace's or a user's, as a token's
            // callback does: the pool's job carries that of the thread that left it the line
            if (tell is not null && isElsewhere && next.Context is { } context)
            {
                ExecutionContext.Run(
                    context,
                    static (told) =>
                    {
                        (told as Action)?.Invoke();
                    },
                    tell);
            }
            else
            {
                tell?.Invoke();
            }
        }
    }

    // what a place tells, which nothing changes from then on
    private Action? Begin(Telling telling)
    {
        lock (_gate)
        {
            telling.IsBegun = true;
            _lines[telling.ConnectionHandle].Teller = Environment.CurrentManagedThreadId;

            return telling.Tell;
        }
    }

    // the place behind one told, if it is open; the line let go of otherwise, for the thread that
    // opens it to take
    private Telling? After(Telling told)
    {
        lock (_gate)
        {
            var line = _lines[told.ConnectionHandle];

            _ = line.Waiting.Dequeue();
            line.Teller = null;

            if (line.Shortened is { } shortened && line.Waiting.Count <= shortened.Left)
            {
                line.Shortened = null;
                shortened.Reached.SetResult();
            }

            if (line.Waiting.TryPeek(out var next) && next.Opener is not null)
            {
                return next;
            }

            line.IsTelling = false;

            if (next is null)
            {
                _lines.Remove(told.ConnectionHandle);
            }

            return null;
        }
    }

    private sealed class Line
    {
        public Queue<Telling> Waiting { get; } = new();

        public bool IsTelling { get; set; }

        /// <summary>The thread that runs a place's listeners now; none between two places.</summary>
        public int? Teller { get; set; }

        /// <summary>The place taken last.</summary>
        public Telling? Last { get; set; }

        /// <summary>What waits for it to be short again, and how short.</summary>
        public (TaskCompletionSource Reached, int Left)? Shortened { get; set; }
    }
}

/// <summary>One event's place in its connection's line.</summary>
internal sealed class Telling(string connectionHandle, Action? tell)
{
    public string ConnectionHandle { get; } = connectionHandle;

    /// <summary>What calls its listeners; none when nobody hears it.</summary>
    // ! it never throws, each listener under a ListenerGuard: a throw would leave the line taken, and
    // what waits there untold
    public Action? Tell { get; set; } = tell;

    /// <summary>The ambient context of the thread that raised it; none where that thread lets none flow.</summary>
    public ExecutionContext? Context { get; set; } = tell is null ? null : ExecutionContext.Capture();

    /// <summary>Whether its listeners are being called, or were.</summary>
    public bool IsBegun { get; set; }

    /// <summary>The thread that opened it; none until then.</summary>
    public int? Opener { get; set; }
}
