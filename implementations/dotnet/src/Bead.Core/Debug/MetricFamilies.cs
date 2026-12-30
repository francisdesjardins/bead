namespace Bead;

/// <summary>What a family says of itself.</summary>
public sealed record MetricFamilyOptions
{
    /// <summary>What it measures, in a sentence, for whoever reads the text or a dashboard; never blank.</summary>
    public required string Help { get; init; }

    /// <summary>
    /// The labels each of its samples carries, in the order they are written; none by default.
    /// Prometheus sets <c>job</c> and <c>instance</c> on every series of a target, and stores a label
    /// of either name as <c>exported_job</c> or <c>exported_instance</c>.
    /// </summary>
    public IReadOnlyList<string> LabelNames { get; init; } = [];
}

/// <summary>
/// A family an application declared on its registry, by <see cref="MetricsRegistry.DeclareGauge"/> or
/// <see cref="MetricsRegistry.DeclareCounter"/>, under which it hands its samples to that registry's
/// exposition.
/// </summary>
public sealed class MetricFamily
{
    internal MetricFamily(FamilyHead head, IReadOnlyList<string> labelNames)
    {
        Head = head;
        LabelNames = labelNames;
    }

    /// <summary>Its name, as it was declared.</summary>
    public string Name
    {
        get
        {
            return Head.Name;
        }
    }

    internal FamilyHead Head { get; }

    internal IReadOnlyList<string> LabelNames { get; }

    /// <summary>Whether it is a counter, whose value is never under 0.</summary>
    internal bool IsCounter
    {
        get
        {
            return Head.Type == MetricFamilies.Counter;
        }
    }
}

/// <summary>The families of one registry's application (spec/debugging.md, 7.8).</summary>
internal interface IMetricFamilies
{
    /// <summary>Declares a family, or throws an <see cref="ArgumentException"/> that ends with 7.8's reason.</summary>
    MetricFamily Declare(MetricFamily family);

    /// <summary>Whether it declared <paramref name="family"/>, another registry's of the same name being none of its own.</summary>
    bool Declared(MetricFamily family);
}

/// <summary>
/// The families an application declares on its registry (spec/debugging.md, 7.8): what one is, and what
/// refuses one. Their samples are <see cref="MetricReadings"/>'. Declared from any thread.
/// </summary>
internal sealed class MetricFamilies : IMetricFamilies
{
    internal const string Counter = "counter";
    internal const string Gauge = "gauge";

    // the suffix OpenMetrics gives a counter's total
    private const string CounterSuffix = "_total";

    // the names that are Bead's own, and those Prometheus writes for each target it scrapes
    private static readonly string[] KeptPrefixes = ["bead_", "rpc_", "scrape_"];
    private const string KeptName = "up";

    // the suffixes OpenMetrics gives the series of a counter, a histogram and a summary
    private static readonly string[] OtherTypesSuffixes = [CounterSuffix, "_sum", "_count", "_bucket", "_created"];

    // the labels a histogram's buckets and a summary's quantiles are told apart by
    private static readonly string[] KeptLabels = ["le", "quantile"];

    private readonly Lock _gate = new();

    // each family declared, by the name OpenMetrics gives it
    private readonly Dictionary<string, MetricFamily> _families = new(StringComparer.Ordinal);

    // helpers

    // the name OpenMetrics gives a family: a counter's without its _total
    private static string StemOf(string name)
    {
        return name.EndsWith(CounterSuffix, StringComparison.Ordinal) ? name[..^CounterSuffix.Length] : name;
    }

    // ! by ASCII alone: `\w` and char.IsLetterOrDigit take letters the format does not
    private static bool IsWord(string name)
    {
        return name.Length > 0 && !char.IsAsciiDigit(name[0]) && name.All((character) =>
        {
            return char.IsAsciiLetterOrDigit(character) || character == '_';
        });
    }

    // ! asked for a label at all: a caller outside the nullable analysis can give null for one
    private static bool IsLabelName(string name)
    {
        return name is not null && IsWord(name) && !name.StartsWith("__", StringComparison.Ordinal) && !KeptLabels.Contains(name, StringComparer.Ordinal);
    }

    private static bool HasSuffixOfAnotherType(MetricFamily family)
    {
        return family.IsCounter
            ? !family.Name.EndsWith(CounterSuffix, StringComparison.Ordinal)
            : OtherTypesSuffixes.Any((suffix) =>
            {
                return family.Name.EndsWith(suffix, StringComparison.Ordinal);
            });
    }

    // the reason a declaration is refused, the first of 7.8's that applies; none for one that holds.
    // Under the lock
    private string? ReasonAgainst(MetricFamily family)
    {
        var name = family.Name;

        if (!IsWord(name) || name[0] == '_')
        {
            return "not a family name";
        }

        if (name == KeptName || KeptPrefixes.Any((prefix) =>
        {
            return name.StartsWith(prefix, StringComparison.Ordinal);
        }))
        {
            return "a name kept";
        }

        if (HasSuffixOfAnotherType(family))
        {
            return "a suffix of another type";
        }

        if (_families.ContainsKey(StemOf(name)))
        {
            return "a name held";
        }

        if (family.Head.Help.AsSpan().Trim("\t ").IsEmpty)
        {
            return "no help";
        }

        if (!family.LabelNames.All(IsLabelName))
        {
            return "not a label name";
        }

        return family.LabelNames.Distinct(StringComparer.Ordinal).Count() == family.LabelNames.Count ? null : "a label named twice";
    }

    // definition

    /// <inheritdoc/>
    public MetricFamily Declare(MetricFamily family)
    {
        lock (_gate)
        {
            if (ReasonAgainst(family) is { } reason)
            {
                throw new ArgumentException(
                    $"the metrics registry is given the {family.Head.Type} {DebugFilter.QuotedOf(family.Name)}, its labels [{string.Join(',', family.LabelNames.Select((label) =>
                    {
                        return label is null ? "null" : DebugFilter.QuotedOf(label);
                    }))}]: {reason}");
            }

            _families.Add(StemOf(family.Name), family);

            return family;
        }
    }

    /// <inheritdoc/>
    public bool Declared(MetricFamily family)
    {
        lock (_gate)
        {
            return _families.TryGetValue(StemOf(family.Name), out var held) && ReferenceEquals(held, family);
        }
    }
}
