namespace Bead;

/// <summary>How a call ended, as its handled count names it (spec/debugging.md, 8.4).</summary>
internal enum CallOutcome
{
    /// <summary>Its result went, or came, whole.</summary>
    Result,

    /// <summary>A failure, by its code.</summary>
    Failure,

    /// <summary>Its time passed: a call made's alone.</summary>
    Timeout,

    /// <summary>Its requester, or its caller, cancelled it.</summary>
    Cancelled,

    /// <summary>Its connection closed, was not open, or its side was disposed.</summary>
    Closed,

    /// <summary>Anything else: no answer handed to its transport, or a transport that refused it.</summary>
    Error,
}

/// <summary>A call's role, which parts the call families (8.2): the calls a side makes, and those it answers.</summary>
internal enum CallRole
{
    /// <summary>A call the side makes.</summary>
    Client,

    /// <summary>A call the side answers.</summary>
    Server,
}

/// <summary>
/// The codes a series takes, as spec/debugging.md 7.6 lists them: section 8's by their number, then
/// <c>application</c> and <c>_OTHER</c>, each with its index among the 25, from which every table
/// below is cut.
/// </summary>
internal static class MetricsCodes
{
    // constants

    /// <summary>The index of <c>application</c>, a procedure's own failure.</summary>
    public const int Application = 23;

    /// <summary>The index of <c>_OTHER</c>, a code section 8 names none of.</summary>
    public const int Other = 24;

    /// <summary>The index of <c>PROCEDURE_FAILED</c>.</summary>
    public const int ProcedureFailed = 21;

    /// <summary>Every code a label holds, in the exposition's order: section 8's by number, then the two.</summary>
    public static readonly string[] Names =
    [
        "ENVELOPE_MALFORMED", "LAYOUT_UNSUPPORTED", "KIND_UNSUPPORTED", "ENVELOPE_TOO_LARGE",
        "DESTINATION_UNKNOWN", "DESTINATION_UNREACHABLE", "SERVICE_UNKNOWN", "PROCEDURE_UNKNOWN",
        "CALL_UNKNOWN", "SUBSCRIPTION_UNKNOWN", "SUBSCRIPTION_UNSUPPORTED",
        "SESSION_REQUIRED", "ACCESS_DENIED", "PAYLOAD_TOO_LARGE", "CAPACITY_EXCEEDED", "CREDENTIAL_UNSUPPORTED",
        "CHUNK_INVALID", "CREDIT_EXCEEDED", "PAYLOAD_UNDECODABLE", "TRANSFER_STALLED", "PAYLOAD_INVALID",
        "PROCEDURE_FAILED", "DESTINATION_LOST",
        "application", "_OTHER",
    ];

    // section 8's numbers, in the order of the names above
    private static readonly ushort[] Numbers = [1, 2, 3, 4, 16, 17, 18, 19, 20, 21, 22, 32, 33, 34, 35, 36, 48, 49, 50, 51, 52, 64, 65];

    // by a protocol code's number, its index; -1 for a number section 8 names none of
    private static readonly int[] ByNumber = IndexOfNumbers();

    /// <summary>The 15 codes of a procedure's series in the server families, by their indices.</summary>
    public static readonly int[] Server = [IndexOf(18), IndexOf(19), IndexOf(22), IndexOf(32), IndexOf(33), IndexOf(34), IndexOf(35), IndexOf(36), IndexOf(48), IndexOf(49), IndexOf(50), IndexOf(51), IndexOf(52), IndexOf(64), Application];

    /// <summary>The ten codes that are an error of the side that answers under <c>_OTHER</c>.</summary>
    public static readonly int[] OtherErrors = [IndexOf(2), IndexOf(3), IndexOf(16), IndexOf(17), IndexOf(18), IndexOf(19), IndexOf(22), IndexOf(64), IndexOf(65), Other];

    /// <summary>Every one of the 25, by its index.</summary>
    public static readonly int[] Every = [.. Enumerable.Range(0, Names.Length)];

    // helpers

    private static int[] IndexOfNumbers()
    {
        var indices = new int[Numbers[^1] + 1];

        Array.Fill(indices, -1);

        for (var index = 0; index < Numbers.Length; index += 1)
        {
            indices[Numbers[index]] = index;
        }

        return indices;
    }

    private static int IndexOf(ushort number)
    {
        return ByNumber[number];
    }

    // definition

    /// <summary>
    /// A failure's code, by its index: a procedure's own <c>application</c>; a protocol code by its
    /// name in section 8; one section 8 names none of, <c>_OTHER</c>.
    /// </summary>
    public static int IndexOf(Failure failure)
    {
        if (failure.Scope == FailureScope.Application)
        {
            return Application;
        }

        return failure.Code < ByNumber.Length && ByNumber[failure.Code] is var index and >= 0 ? index : Other;
    }
}

/// <summary>
/// The buckets of a call's duration, 18 bounds and <c>+Inf</c> (spec/debugging.md 11.3), each
/// written as its <c>le</c> from a table: no number is formatted as it is written.
/// </summary>
internal static class MetricsBuckets
{
    /// <summary>How many buckets a histogram writes: 18 bounds and <c>+Inf</c>.</summary>
    public const int Count = 19;

    /// <summary>Each bucket's <c>le</c>, OpenMetrics' canonical number for its bound, rising, then <c>+Inf</c>.</summary>
    public static readonly string[] Les =
    [
        "0.0001", "0.00025", "0.0005", "0.001", "0.0025", "0.005", "0.01", "0.025", "0.05", "0.1",
        "0.25", "0.5", "1.0", "2.5", "5.0", "10.0", "30.0", "60.0", "+Inf",
    ];

    // the bounds, in microseconds, rising
    private static readonly long[] Bounds =
    [
        100, 250, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000,
        250_000, 500_000, 1_000_000, 2_500_000, 5_000_000, 10_000_000, 30_000_000, 60_000_000,
    ];

    /// <summary>
    /// The first bucket a duration falls in, whose bound is it or more: an integer comparison; past
    /// the last bound, <c>+Inf</c>'s. It falls in every one after too.
    /// </summary>
    public static int Of(long microseconds)
    {
        var index = Array.BinarySearch(Bounds, microseconds);

        return index >= 0 ? index : ~index;
    }
}

/// <summary>
/// What a series of calls counts by its outcome: its columns, in the exposition's order — an outcome,
/// and under <c>failure</c> each code its family's exits can end with (7.6) — and where each end
/// counts.
/// </summary>
internal sealed class CallTable
{
    // the outcomes of a call answered, and of a call made, in their order (12.3)
    private static readonly CallOutcome[] Answered = [CallOutcome.Result, CallOutcome.Failure, CallOutcome.Cancelled, CallOutcome.Closed, CallOutcome.Error];
    private static readonly CallOutcome[] Made = [CallOutcome.Result, CallOutcome.Failure, CallOutcome.Timeout, CallOutcome.Cancelled, CallOutcome.Closed, CallOutcome.Error];

    // by an outcome, its column; -1 for failure, which its code places, and for one the role has not
    private readonly int[] _outcomes = new int[Made.Length];

    // by a code's index, its column under failure; -1 for one the table has not
    private readonly int[] _codes = new int[MetricsCodes.Names.Length];

    private CallTable((CallOutcome[] Outcomes, int[] Codes) taken, int[]? errors)
    {
        var columns = new List<string>();

        // * every end has a status, and error_type repeats it where the end is an error (8.4)
        static string Labels(string status, bool isError)
        {
            return isError ? $",error_type=\"{status}\",rpc_status_code=\"{status}\"" : $",rpc_status_code=\"{status}\"";
        }


        Array.Fill(_outcomes, -1);
        Array.Fill(_codes, -1);

        foreach (var outcome in taken.Outcomes)
        {
            if (outcome != CallOutcome.Failure)
            {
                _outcomes[(int)outcome] = columns.Count;
                columns.Add(Labels(NameOf(outcome), outcome != CallOutcome.Result && (errors is null || outcome == CallOutcome.Error)));

                continue;
            }

            foreach (var code in taken.Codes)
            {
                _codes[code] = columns.Count;
                columns.Add(Labels(MetricsCodes.Names[code], errors is null || errors.Contains(code)));
            }
        }

        Columns = columns;
    }

    /// <summary>A procedure's, in the server families: 19 columns, 15 codes.</summary>
    public static CallTable ServerProcedure { get; } = new((Answered, MetricsCodes.Server), [MetricsCodes.ProcedureFailed]);

    /// <summary><c>_OTHER</c>'s, in the server families: 29 columns, every code.</summary>
    public static CallTable ServerOther { get; } = new((Answered, MetricsCodes.Every), MetricsCodes.OtherErrors);

    /// <summary>A procedure's and <c>_OTHER</c>'s, in the client families: 30 columns, every code.</summary>
    public static CallTable Client { get; } = new((Made, MetricsCodes.Every), null);

    /// <summary>Its columns, in the exposition's order: an outcome, and its code under failure.</summary>
    public IReadOnlyList<string> Columns { get; }

    private static string NameOf(CallOutcome outcome)
    {
        return outcome switch
        {
            CallOutcome.Result => "OK",
            CallOutcome.Timeout => "timeout",
            CallOutcome.Cancelled => "cancelled",
            CallOutcome.Closed => "closed",
            _ => "error",
        };
    }

    /// <summary>
    /// The column an end counts in: its outcome's, or, for a failure, its code's; a code its table
    /// has none of counts as PROCEDURE_FAILED.
    /// </summary>
    public int ColumnOf((CallOutcome Outcome, Failure? Failure) ending)
    {
        if (ending.Outcome != CallOutcome.Failure)
        {
            // ! a role counts the outcomes it has alone: a call answered never times out
            return _outcomes[(int)ending.Outcome] is var column and >= 0 ? column : _outcomes[(int)CallOutcome.Error];
        }

        var coded = ending.Failure is { } failure ? _codes[MetricsCodes.IndexOf(failure)] : -1;

        // a code its table has no column for, which a resolver registered on its router itself
        // alone can answer, counts as PROCEDURE_FAILED, the code a service manager answers in its
        // place, since no count makes a series (spec/debugging.md 9.8); a table of every code has a
        // column for each, _OTHER among them
        return coded >= 0 ? coded : _codes[MetricsCodes.ProcedureFailed];
    }
}

/// <summary>
/// What one series of calls held at one reading: its started count, its handled counts by column,
/// each bucket's own count, and its sum in whole microseconds.
/// </summary>
/// <param name="Started">Its started count, never below the sum of its handled counts.</param>
/// <param name="Ends">Each end, by column.</param>
internal sealed record CallReading(long Started, CallEndReading[] Ends);

/// <summary>One end's counts from an exposition's reading.</summary>
internal readonly record struct CallEndReading
{
    /// <summary>The buckets, when this end has a histogram.</summary>
    public long[]? Buckets { get; init; }

    /// <summary>The duration sum in whole microseconds.</summary>
    public long Sum { get; init; }

    /// <summary>The number of calls that ended this way.</summary>
    public long Count { get; init; }
}

/// <summary>
/// One series of calls, made at 0 as its procedure is declared, or as its registry is given to a
/// router for <c>_OTHER</c>: its started count, its handled counts by column, and its duration's
/// buckets and sum, each in whole microseconds. Counted with no lock and no allocation, from any
/// thread; read by the exposition, once a series.
/// </summary>
internal sealed class CallSeries(CallTable table, string labels)
{
    // each bucket's own count, the exposition adding them up as it writes them
    private readonly long[] _buckets = new long[table.Columns.Count * MetricsBuckets.Count];
    private readonly long[] _sums = new long[table.Columns.Count];
    private long _started;

    /// <summary>Its labels as the exposition writes them, before the labels of a call's end.</summary>
    public string Labels { get; } = labels;

    /// <summary>Its columns.</summary>
    public CallTable Table { get; } = table;

    /// <summary>A call started.</summary>
    public void Start()
    {
        Interlocked.Increment(ref _started);
    }

    /// <summary>A call ended, so long after it started: every end is observed (11.2).</summary>
    public void End((CallOutcome Outcome, Failure? Failure) ending, long microseconds)
    {
        var column = Table.ColumnOf(ending);

        // ! its bucket, then its sum, which Read reads backwards
        Interlocked.Increment(ref _buckets[(column * MetricsBuckets.Count) + MetricsBuckets.Of(microseconds)]);
        Interlocked.Add(ref _sums[column], microseconds);
    }

    /// <summary>
    /// Its counts at one reading (spec/debugging.md 8.5), read in the reverse of the order a call
    /// counts them — its sum, its buckets, its handled counts, then its started count — while other
    /// threads go on counting: an end it reads in a bucket it reads among its handled counts too, and
    /// a call it reads ended it reads started.
    /// </summary>
    public CallReading Read()
    {
        var ends = new CallEndReading[_sums.Length];
        Span<long> read = stackalloc long[MetricsBuckets.Count];

        for (var column = 0; column < ends.Length; column += 1)
        {
            var sum = Volatile.Read(ref _sums[column]);
            var count = 0L;

            for (var index = 0; index < read.Length; index += 1)
            {
                read[index] = Volatile.Read(ref _buckets[(column * MetricsBuckets.Count) + index]);
                count += read[index];
            }

            ends[column] = new CallEndReading
            {
                Buckets = column == 0 || count != 0 ? read.ToArray() : null,
                Sum = sum,
                Count = count,
            };
        }

        return new CallReading(Volatile.Read(ref _started), ends);
    }
}

/// <summary>
/// A procedure's subscriptions dropped, at either end, by code: none and every one of the 25 (7.6),
/// made at 0 as it is declared and held by the side that counts it.
/// </summary>
internal sealed class DroppedSeries(string labels, bool isServer)
{
    // by a code's index, then none at the end
    private readonly long[] _counts = new long[MetricsCodes.Names.Length + 1];

    /// <summary>Its labels as the exposition writes them, but <c>code</c>.</summary>
    public string Labels { get; } = labels;

    // where none counts
    private static int None
    {
        get
        {
            return MetricsCodes.Names.Length;
        }
    }

    /// <summary>A subscription dropped: by its failure's code, or none for none; every code has its series.</summary>
    public void Drop(Failure? failure)
    {
        Interlocked.Increment(ref _counts[failure is null ? None : MetricsCodes.IndexOf(failure)]);
    }

    /// <summary>Its series, in the exposition's order: none first, then by code; each with its count.</summary>
    public IEnumerable<(string Labels, long Count)> Series()
    {
        for (var index = 0; index < MetricsCodes.Names.Length; index += 1)
        {
            var status = MetricsCodes.Names[index];

            yield return (!isServer || index == MetricsCodes.ProcedureFailed ? $",error_type=\"{status}\",rpc_status_code=\"{status}\"" : $",rpc_status_code=\"{status}\"", Volatile.Read(ref _counts[index]));
        }

        yield return (isServer ? ",rpc_status_code=\"closed\"" : ",error_type=\"closed\",rpc_status_code=\"closed\"", Volatile.Read(ref _counts[None]));
    }
}

/// <summary>A procedure's notifications at the side that notifies: sent and failed, and its subscriptions dropped there.</summary>
internal sealed class NotifyingSeries(string labels, DroppedSeries dropped)
{
    private long _sent;
    private long _failed;

    /// <summary>Its labels as the exposition writes them, but <c>outcome</c>.</summary>
    public string Labels { get; } = labels;

    /// <summary>Its subscriptions dropped, at the side that notifies.</summary>
    public DroppedSeries Dropped { get; } = dropped;

    /// <summary>A notification handed to its transport for one subscription.</summary>
    public void Sent()
    {
        Interlocked.Increment(ref _sent);
    }

    /// <summary>A notification that could not be.</summary>
    public void Failed()
    {
        Interlocked.Increment(ref _failed);
    }

    /// <summary>Its sent count, then its failed one.</summary>
    public (long Sent, long Failed) Counts()
    {
        return (Volatile.Read(ref _sent), Volatile.Read(ref _failed));
    }
}

/// <summary>A procedure's notifications at the side that hears: heard, and its subscriptions dropped there.</summary>
internal sealed class HearingSeries(string labels, DroppedSeries dropped)
{
    private long _heard;

    /// <summary>Its labels as the exposition writes them.</summary>
    public string Labels { get; } = labels;

    /// <summary>Its subscriptions dropped, at the side that hears.</summary>
    public DroppedSeries Dropped { get; } = dropped;

    /// <summary>A notification its router paired with a subscription it holds.</summary>
    public void Heard()
    {
        Interlocked.Increment(ref _heard);
    }

    /// <summary>Its heard count.</summary>
    public long Count()
    {
        return Volatile.Read(ref _heard);
    }
}

/// <summary>A resolver's series: its calls answered, and its notifications sent when its procedure notifies.</summary>
/// <param name="Calls">Its calls, in the server families.</param>
/// <param name="Notifying">Its notifications, at the side that notifies; none when its procedure notifies none.</param>
internal sealed record ResolverSeries(CallSeries Calls, NotifyingSeries? Notifying);

/// <summary>
/// What one router counts into: its registry and its <c>_OTHER</c> series, made as the registry
/// is given to it.
/// </summary>
internal sealed class RouterSeries(MetricsRegistry registry)
{
    /// <summary>The calls it answers that it has no declaration for.</summary>
    public CallSeries Answered { get; } = registry.CallsOf((CallRole.Server, null));

    /// <summary>The calls it makes that carry no series.</summary>
    public CallSeries Made { get; } = registry.CallsOf((CallRole.Client, null));

    /// <summary>Runs <paramref name="declare"/>, whose declarations its registry keeps together, all or none.</summary>
    public void Together(Action declare)
    {
        registry.Together(declare);
    }

    /// <summary>A resolver registered: its procedure to the server families, and to the notification families when it notifies.</summary>
    public ResolverSeries DeclareResolver(Procedure procedure, bool notifies)
    {
        return registry.DeclareResolver((procedure, notifies));
    }

    /// <summary>A requester made: its procedure to the client families.</summary>
    public CallSeries DeclareRequester(Procedure procedure)
    {
        return registry.DeclareRequester(procedure);
    }

    /// <summary>A notification registered, on the side that hears: its procedure to the notification families.</summary>
    public HearingSeries DeclareNotification(Procedure procedure)
    {
        return registry.DeclareNotification(procedure);
    }
}

/// <summary>
/// A call counted as it started: its series, and its clock's monotonic reading then, which its end
/// reads again, for its duration in whole microseconds (spec/debugging.md 11.1).
/// </summary>
internal readonly struct StartedCall
{
    /// <summary>The series it counts into.</summary>
    public required CallSeries Series { get; init; }

    /// <summary>The clock its router runs on.</summary>
    public required TimeProvider Clock { get; init; }

    /// <summary>Its clock's monotonic reading as it started.</summary>
    public required long Timestamp { get; init; }

    /// <summary>
    /// How a call that failed with <paramref name="reason"/> ended: a failure by its code; its time
    /// passed; cancelled; its connection closed, not open, or its side disposed; anything else an
    /// error.
    /// </summary>
    public static (CallOutcome Outcome, Failure? Failure) EndingOf(Exception reason)
    {
        return reason switch
        {
            FailureException failure => (CallOutcome.Failure, failure.Failure),
            TimeoutException => (CallOutcome.Timeout, null),
            OperationCanceledException => (CallOutcome.Cancelled, null),
            DisconnectException => (CallOutcome.Closed, null),
            _ => (CallOutcome.Error, null),
        };
    }

    /// <summary>It ended, now: a ticks' difference over 10, its fraction dropped.</summary>
    public void End((CallOutcome Outcome, Failure? Failure) ending)
    {
        Series.End(ending, Clock.GetElapsedTime(Timestamp).Ticks / TimeSpan.TicksPerMicrosecond);
    }
}
