using System.Globalization;
using System.Text;

namespace Bead;

/// <summary>How a metrics registry is built.</summary>
public sealed record MetricsRegistryOptions
{
    /// <summary>
    /// The procedures each group of its families names at most — its client families, its server
    /// families, its notification families — a whole number from 1 to 2,147,483,647; 1,000 when
    /// none is said. A declaration that
    /// would name one more is an <see cref="ArgumentException"/>, as it is made; <c>_OTHER</c>'s
    /// series count against none.
    /// </summary>
    public int MaximumProcedures { get; init; } = 1_000;
}

/// <summary>What a registry writes: its media type, and its text.</summary>
/// <param name="ContentType">
/// The media type of the Prometheus text format 0.0.4, which a scrape is served with:
/// <c>text/plain; version=0.0.4; charset=utf-8</c>.
/// </param>
/// <param name="Text">Its families, each line ended by a line feed; empty for a registry that holds no series.</param>
public sealed record MetricsExposition(string ContentType, string Text);

/// <summary>
/// The series of a requester's calls, which its router's <c>DeclareRequester</c> gives back as the
/// requester is made, and which each of its calls carries to its router's request as
/// <see cref="RouterRequest.Series"/>: a call reaches its series through it, with no lookup. A router
/// given no registry gives none.
/// </summary>
public sealed class ProcedureSeries
{
    internal ProcedureSeries(CallSeries calls)
    {
        Calls = calls;
    }

    /// <summary>Its calls, in the client families.</summary>
    internal CallSeries Calls { get; }
}

/// <summary>
/// What a side counts of its calls and its notifications, beside the wire (spec/debugging.md,
/// sections 7 to 12): a router given one counts at its gates, and one given to two routers sums
/// them. It holds the series of what its routers declare, made at 0 as each is declared, and its
/// routers' <c>_OTHER</c> series, made as it is given to each; a count never makes a series. It
/// writes them in the Prometheus text format 0.0.4, as <see cref="Exposition()"/> gives them, for an
/// application to serve where it likes: Bead opens no port. Counted from any thread, with no lock. An
/// application's own gauges and counters are declared on it, and written with Bead's.
/// </summary>
public sealed class MetricsRegistry
{
    // constants

    private const string MediaType = "text/plain; version=0.0.4; charset=utf-8";

    // the label a value a series does not know is written as, for its service and its procedure
    private const string Other = "_OTHER";

    // each group of families, as a declaration past its ceiling names it
    private const string ClientFamilies = "client families";
    private const string NotificationFamilies = "notification families";
    private const string ServerFamilies = "server families";

    // the families, in the order of their names, each with its type and its help (8.1); the
    // exposition's own gauge is MetricReadings'
    private const string ClientDuration = "rpc_client_call_duration_seconds";
    private const string ClientHandled = "bead_client_call_handled_total";
    private const string ClientStarted = "bead_client_call_started_total";
    private const string Heard = "bead_notifications_heard_total";
    private const string Sent = "bead_notifications_sent_total";
    private const string ServerDuration = "rpc_server_call_duration_seconds";
    private const string ServerHandled = "bead_server_call_handled_total";
    private const string ServerStarted = "bead_server_call_started_total";
    private const string ClientDropped = "bead_client_subscriptions_dropped_total";
    private const string ServerDropped = "bead_server_subscriptions_dropped_total";

    private static readonly Dictionary<string, (string Type, string Help)> Families = new(StringComparer.Ordinal)
    {
        [ClientDuration] = ("histogram", "Measures the duration of an outgoing Remote Procedure Call (RPC)."),
        [ClientHandled] = ("counter", "Each call this side made, as it ended, by its outcome."),
        [ClientStarted] = ("counter", "Each call this side made, as its router took it."),
        [Heard] = ("counter", "Each notification heard under a subscription this side holds."),
        [Sent] = ("counter", "Each notification for one subscription, handed to its transport or not."),
        [ServerDuration] = ("histogram", "Measures the duration of an incoming Remote Procedure Call (RPC)."),
        [ServerHandled] = ("counter", "Each call this side answered, as it ended, by its outcome."),
        [ServerStarted] = ("counter", "Each call this side answered, as its request opened it."),
        [ClientDropped] = ("counter", "Each subscription this side opened, ended other than by its own cancel."),
        [ServerDropped] = ("counter", "Each subscription this side answered, ended other than by its client's cancel."),
    };

    // the declarations, and the series they made, kept under one lock: declared from any thread
    private readonly Lock _gate = new();
    private readonly int _maximumProcedures;

    // the one name each address is held under; a service's revision keys no series, so none is held
    private readonly Dictionary<ProcedureAddress, string> _names = [];

    // the addresses each group of families names, for its ceiling (7.4)
    private readonly HashSet<ProcedureAddress> _client = [];
    private readonly HashSet<ProcedureAddress> _server = [];
    private readonly HashSet<ProcedureAddress> _notification = [];

    // the series made: of calls by role, address — none for _OTHER — and type; of notifications by
    // address
    private readonly Dictionary<(CallRole Role, ProcedureAddress? Address), CallSeries> _calls = [];
    private readonly Dictionary<ProcedureAddress, NotifyingSeries> _notifying = [];
    private readonly Dictionary<ProcedureAddress, HearingSeries> _hearing = [];
    private readonly Dictionary<(ProcedureAddress Address, bool IsServer), DroppedSeries> _dropped = [];

    // the application's own (7.8)
    private readonly MetricFamilies _families;
    private readonly MetricReadings _readings;

    // what takes back each addition of the declarations under way together, none otherwise
    private List<Action>? _withdrawing;

    /// <summary>
    /// A registry, with its options: a ceiling outside 1 to 2,147,483,647 is an
    /// <see cref="ArgumentException"/> (debugging 7.4).
    /// </summary>
    public MetricsRegistry(MetricsRegistryOptions? options = null)
    {
        var maximumProcedures = (options ?? new MetricsRegistryOptions()).MaximumProcedures;

        if (maximumProcedures < 1)
        {
            throw new ArgumentException(string.Create(CultureInfo.InvariantCulture,
                $"{nameof(MetricsRegistryOptions.MaximumProcedures)} is a whole number from 1 to 2147483647, not {maximumProcedures}"));
        }

        _maximumProcedures = maximumProcedures;
        _families = new MetricFamilies();
        _readings = new MetricReadings(_families);
    }

    // helpers

    // a _sum, from its whole microseconds (12.5): its whole seconds, then, when microseconds remain,
    // a point and their six digits less their trailing zeros; never an exponent
    private static string SecondsOf(long microseconds)
    {
        var whole = (microseconds / 1_000_000).ToString(CultureInfo.InvariantCulture);
        var under = microseconds % 1_000_000;

        return under == 0 ? whole : $"{whole}.{under.ToString("D6", CultureInfo.InvariantCulture).TrimEnd('0')}";
    }

    private static string CountOf(long count)
    {
        return count.ToString(CultureInfo.InvariantCulture);
    }

    // the order of series within a family (12.3): by service id, then procedure id, as numbers,
    // _OTHER last
    private static (bool IsOther, int ServiceId, int ProcedureId) OrderOf(ProcedureAddress? address)
    {
        return address is { } held ? (false, held.ServiceId, held.ProcedureId) : (true, 0, 0);
    }

    // a procedure's labels as a series writes them first: its service's id in decimal, its name
    private string LabelsOf(ProcedureAddress? address)
    {
        return address is { } held
            ? string.Create(CultureInfo.InvariantCulture, $"rpc_method=\"{held.ServiceId}/{ExpositionWriter.LabelValueOf(_names[held])}\"")
            : $"rpc_method=\"{Other}\"";
    }

    // a declaration of a procedure to some groups of families, or its refusal (7.3): an address held
    // under another name, compared exactly; a name its service holds at another address, the two
    // one by spec 16.6; or one procedure past a group's ceiling. Its service at another revision
    // takes the same series, which no label tells apart (8.1). Under the lock; a declaration refused
    // declares nothing
    private void Declare(Procedure procedure, (HashSet<ProcedureAddress> Addresses, string What)[] groups)
    {
        var address = procedure.Address;
        var name = procedure.ProcedureName;

        if (_names.TryGetValue(address, out var held) && !string.Equals(held, name, StringComparison.Ordinal))
        {
            throw new ArgumentException(
                string.Create(CultureInfo.InvariantCulture, $"the metrics registry holds {address.ServiceId}/{address.ProcedureId} as {DebugFilter.QuotedOf(held)}, and is given {DebugFilter.QuotedOf(name)}: another name at its address"),
                nameof(procedure));
        }

        foreach (var (other, otherName) in _names)
        {
            if (other.ServiceId == address.ServiceId && other != address && Identity.AreOneName(otherName, name))
            {
                throw new ArgumentException(
                    string.Create(CultureInfo.InvariantCulture, $"the metrics registry holds {DebugFilter.QuotedOf(otherName)} at {other.ServiceId}/{other.ProcedureId}, and is given {DebugFilter.QuotedOf(name)} at {address.ServiceId}/{address.ProcedureId}: its name at another address"),
                    nameof(procedure));
            }
        }

        foreach (var (addresses, what) in groups)
        {
            if (!addresses.Contains(address) && addresses.Count >= _maximumProcedures)
            {
                throw new ArgumentException(
                    string.Create(CultureInfo.InvariantCulture, $"the metrics registry's {what} name {_maximumProcedures} procedures at most, and {address.ServiceId}/{address.ProcedureId} is one more: past the ceiling"),
                    nameof(procedure));
            }
        }

        if (_names.TryAdd(address, name))
        {
            Added(() =>
            {
                _names.Remove(address);
            });
        }

        foreach (var (addresses, _) in groups)
        {
            if (addresses.Add(address))
            {
                Added(() =>
                {
                    addresses.Remove(address);
                });
            }
        }
    }

    // an addition, and what takes it back should the declarations it is among be refused; under the
    // lock
    private void Added(Action withdraw)
    {
        _withdrawing?.Add(withdraw);
    }

    // a procedure's subscriptions dropped, made at 0 under none and every code, once, whichever end
    // declares it first; under the lock
    private DroppedSeries DroppedOf(ProcedureAddress address, bool isServer)
    {
        if (!_dropped.TryGetValue((address, isServer), out var dropped))
        {
            dropped = new DroppedSeries(LabelsOf(address), isServer);
            _dropped[(address, isServer)] = dropped;
            Added(() =>
            {
                _dropped.Remove((address, isServer));
            });
        }

        return dropped;
    }

    // definition

    /// <summary>
    /// Declares a gauge of the application's own: a value that goes up and down, or a state as 0 or 1.
    /// A name outside <c>[A-Za-z][A-Za-z0-9_]*</c>, one Bead or Prometheus keeps, one the registry holds,
    /// a suffix of another type, a blank help and a label no series can carry are each an
    /// <see cref="ArgumentException"/> (debugging 7.8).
    /// </summary>
    public MetricFamily DeclareGauge(string name, MetricFamilyOptions options)
    {
        ArgumentNullException.ThrowIfNull(name);
        ArgumentNullException.ThrowIfNull(options);

        return DeclareFamily(new FamilyHead { Name = name, Type = MetricFamilies.Gauge, Help = options.Help }, options.LabelNames);
    }

    /// <summary>
    /// Declares a counter of the application's own, whose name ends in <c>_total</c>: a count that only
    /// goes up, or starts again from 0. Refused as <see cref="DeclareGauge"/> refuses.
    /// </summary>
    public MetricFamily DeclareCounter(string name, MetricFamilyOptions options)
    {
        ArgumentNullException.ThrowIfNull(name);
        ArgumentNullException.ThrowIfNull(options);

        return DeclareFamily(new FamilyHead { Name = name, Type = MetricFamilies.Counter, Help = options.Help }, options.LabelNames);
    }

    // its labels copied: a list the caller changes changes no family
    private MetricFamily DeclareFamily(FamilyHead head, IReadOnlyList<string> labelNames)
    {
        return _families.Declare(new MetricFamily(head, [.. labelNames]));
    }

    /// <summary>
    /// Writes every series of Bead's families, as <see cref="Exposition(IReadOnlyList{MetricReading})"/>
    /// writes them when it is handed no reading.
    /// </summary>
    public MetricsExposition Exposition()
    {
        return Exposition([]);
    }

    /// <summary>
    /// Writes every series, in the Prometheus text format 0.0.4 (12.1 to 12.6), and
    /// <paramref name="readings"/>, the samples of the families the application declared: the families in
    /// the order of their names, each one group, its <c># HELP</c> then its <c># TYPE</c>, a family that
    /// holds none left out; its series by service, procedure, type, outcome and code. Each series of
    /// calls is read once, its handled counts before its started count, and each of its lines written
    /// from that one reading (8.5): its <c>_count</c> is the sum of its handled counts (11.2), and what
    /// is under way never reads below 0. Across series, each is read at its own instant, as threads
    /// go on counting. Readings made in one pass over what the application knows agree with each other. A
    /// sample at fault is left out alone, counted in <c>bead_exposition_samples_left_out</c> (12.9). A
    /// reading of a family another registry declared is an <see cref="ArgumentException"/>.
    /// </summary>
    public MetricsExposition Exposition(IReadOnlyList<MetricReading> readings)
    {
        ArgumentNullException.ThrowIfNull(readings);

        List<((CallRole Role, ProcedureAddress? Address) Key, CallSeries Series)> calls;
        List<(ProcedureAddress Address, NotifyingSeries Series)> notifying;
        List<(ProcedureAddress Address, HearingSeries Series)> hearing;
        List<((ProcedureAddress Address, bool IsServer) Key, DroppedSeries Series)> dropped;

        lock (_gate)
        {
            calls = [.. _calls.Select((entry) =>
            {
                return (entry.Key, entry.Value);
            }).OrderBy((entry) =>
            {
                return OrderOf(entry.Key.Address);
            })];
            notifying = [.. _notifying.Select((entry) =>
            {
                return (entry.Key, entry.Value);
            }).OrderBy((entry) =>
            {
                return OrderOf(entry.Key);
            })];
            hearing = [.. _hearing.Select((entry) =>
            {
                return (entry.Key, entry.Value);
            }).OrderBy((entry) =>
            {
                return OrderOf(entry.Key);
            })];
            dropped = [.. _dropped.Select((entry) =>
            {
                return (entry.Key, entry.Value);
            }).OrderBy((entry) =>
            {
                return OrderOf(entry.Key.Address);
            })];
        }

        var writer = new ExpositionWriter();

        FamilyHead HeadOf(string family)
        {
            var (type, help) = Families[family];

            return new FamilyHead { Name = family, Type = type, Help = help };
        }

        void WriteCalls(string family, List<(CallSeries Series, CallReading Reading)> read)
        {
            var head = HeadOf(family);

            writer.Write(head, (text) =>
            {
                foreach (var (series, reading) in read)
                {
                    var lines = new CallLines { Family = family, Reading = reading, Series = series };

                    if (head.Type == "histogram")
                    {
                        WriteDurations(text, lines);
                    }
                    else
                    {
                        WriteHandled(text, lines);
                    }
                }
            });
        }

        void Write(string family, IReadOnlyList<string> lines)
        {
            writer.Write(HeadOf(family), (text) =>
            {
                foreach (var line in lines)
                {
                    text.Append(line).Append('\n');
                }
            });
        }

        // * each series read once, before the first line, its readings kept to the end
        List<(CallSeries Series, CallReading Reading)> ReadOf(CallRole role)
        {
            return [.. calls.Where((entry) =>
            {
                return entry.Key.Role == role;
            }).Select((entry) =>
            {
                return (entry.Series, entry.Series.Read());
            })];
        }

        void WriteDrops(string family, bool isServer)
        {
            Write(family, [.. dropped.Where((entry) =>
            {
                return entry.Key.IsServer == isServer;
            }).SelectMany((entry) =>
            {
                return entry.Series.Series().Select((series) =>
                {
                    return $"{family}{{{entry.Series.Labels}{series.Labels}}} {CountOf(series.Count)}";
                });
            })]);
        }

        void WriteStarted(string family, List<(CallSeries Series, CallReading Reading)> read)
        {
            Write(family, [.. read.Select((entry) =>
            {
                return $"{family}{{{entry.Series.Labels}}} {CountOf(entry.Reading.Started)}";
            })]);
        }

        var made = ReadOf(CallRole.Client);
        var answered = ReadOf(CallRole.Server);

        WriteCalls(ClientHandled, made);
        WriteStarted(ClientStarted, made);
        WriteDrops(ClientDropped, false);
        Write(Heard, [.. hearing.Select((entry) =>
        {
            return $"{Heard}{{{entry.Series.Labels}}} {CountOf(entry.Series.Count())}";
        })]);
        Write(Sent, [.. notifying.SelectMany((entry) =>
        {
            var (sent, failed) = entry.Series.Counts();

            return new[]
            {
                $"{Sent}{{{entry.Series.Labels}}} {CountOf(sent)}",
                $"{Sent}{{{entry.Series.Labels},error_type=\"error\"}} {CountOf(failed)}",
            };
        })]);
        WriteCalls(ServerHandled, answered);
        WriteStarted(ServerStarted, answered);
        WriteDrops(ServerDropped, true);
        WriteCalls(ClientDuration, made);
        WriteCalls(ServerDuration, answered);
        _readings.Write(readings, writer);

        return new MetricsExposition(MediaType, writer.Text());
    }

    // what a family writes of one series of calls
    private readonly record struct CallLines
    {
        public required string Family { get; init; }

        public required CallReading Reading { get; init; }

        public required CallSeries Series { get; init; }
    }

    // a histogram's lines of one series, from its reading
    private static void WriteDurations(StringBuilder text, CallLines lines)
    {
        var (family, reading, series) = (lines.Family, lines.Reading, lines.Series);

        for (var column = 0; column < reading.Ends.Length; column += 1)
        {
            if (reading.Ends[column] is not { Buckets: { } buckets } end)
            {
                continue;
            }

            var labels = $"rpc_system_name=\"bead\",{series.Labels}{series.Table.Columns[column]}";
            var count = 0L;

            for (var index = 0; index < buckets.Length; index += 1)
            {
                count += buckets[index];
                text.Append(family).Append("_bucket{").Append(labels).Append(",le=\"").Append(MetricsBuckets.Les[index]).Append("\"} ").Append(count).Append('\n');
            }

            text.Append(family).Append("_sum{").Append(labels).Append("} ").Append(SecondsOf(end.Sum)).Append('\n');
            text.Append(family).Append("_count{").Append(labels).Append("} ").Append(end.Count).Append('\n');
        }
    }

    // a series' handled lines, from its reading
    private static void WriteHandled(StringBuilder text, CallLines lines)
    {
        var (family, reading, series) = (lines.Family, lines.Reading, lines.Series);

        for (var column = 0; column < reading.Ends.Length; column += 1)
        {
            text.Append(family).Append('{').Append(series.Labels).Append(series.Table.Columns[column]).Append("} ").Append(reading.Ends[column].Count).Append('\n');
        }
    }

    /// <summary>Its series for a router: its <c>_OTHER</c> series made, in its call families.</summary>
    internal RouterSeries Give()
    {
        return new RouterSeries(this);
    }

    /// <summary>
    /// The series of calls of a role and an address — none for <c>_OTHER</c> — made at 0 the first time.
    /// </summary>
    internal CallSeries CallsOf((CallRole Role, ProcedureAddress? Address) call)
    {
        lock (_gate)
        {
            return CallsHeld(call);
        }
    }

    // as CallsOf, under the lock
    private CallSeries CallsHeld((CallRole Role, ProcedureAddress? Address) call)
    {
        if (!_calls.TryGetValue(call, out var series))
        {
            var table = call.Role == CallRole.Client
                ? CallTable.Client
                : call.Address is null ? CallTable.ServerOther : CallTable.ServerProcedure;

            series = new CallSeries(table, LabelsOf(call.Address));
            _calls[call] = series;
            Added(() =>
            {
                _calls.Remove(call);
            });
        }

        return series;
    }

    /// <summary>
    /// Runs <paramref name="declare"/>, whose declarations this thread makes are kept together: one
    /// that throws leaves no name, no place under the ceiling and no series of any of them.
    /// </summary>
    internal void Together(Action declare)
    {
        // * held to the end, so that no other declaration is judged by one that is taken back
        lock (_gate)
        {
            List<Action> withdrawing = [];

            _withdrawing = withdrawing;

            try
            {
                declare();
            }
            catch
            {
                for (var index = withdrawing.Count - 1; index >= 0; index -= 1)
                {
                    withdrawing[index]();
                }

                throw;
            }
            finally
            {
                _withdrawing = null;
            }
        }
    }

    /// <summary>
    /// A resolver registered, its procedure declared to the
    /// server families, and to the notification families as the side that notifies when it notifies;
    /// an <see cref="ArgumentException"/> for one refused (7.3).
    /// </summary>
    internal ResolverSeries DeclareResolver((Procedure Procedure, bool Notifies) resolver)
    {
        var (procedure, notifies) = resolver;

        lock (_gate)
        {
            Declare(procedure, notifies ? [(_server, ServerFamilies), (_notification, NotificationFamilies)] : [(_server, ServerFamilies)]);

            var calls = CallsHeld((CallRole.Server, procedure.Address));

            if (!notifies)
            {
                return new ResolverSeries(calls, null);
            }

            var address = procedure.Address;
            var dropped = DroppedOf(address, true);

            if (!_notifying.TryGetValue(address, out var notifying))
            {
                notifying = new NotifyingSeries(LabelsOf(address), dropped);
                _notifying[address] = notifying;
                Added(() =>
                {
                    _notifying.Remove(address);
                });
            }

            return new ResolverSeries(calls, notifying);
        }
    }

    /// <summary>
    /// A requester made, its procedure declared to the client
    /// families; an <see cref="ArgumentException"/> for one refused (7.3).
    /// </summary>
    internal CallSeries DeclareRequester(Procedure procedure)
    {
        lock (_gate)
        {
            Declare(procedure, [(_client, ClientFamilies)]);

            return CallsHeld((CallRole.Client, procedure.Address));
        }
    }

    /// <summary>
    /// A notification registered on the side that hears, its procedure declared to the notification
    /// families; an <see cref="ArgumentException"/> for one refused (7.3).
    /// </summary>
    internal HearingSeries DeclareNotification(Procedure procedure)
    {
        lock (_gate)
        {
            Declare(procedure, [(_notification, NotificationFamilies)]);

            var address = procedure.Address;
            var dropped = DroppedOf(address, false);

            if (!_hearing.TryGetValue(address, out var hearing))
            {
                hearing = new HearingSeries(LabelsOf(address), dropped);
                _hearing[address] = hearing;
                Added(() =>
                {
                    _hearing.Remove(address);
                });
            }

            return hearing;
        }
    }
}
