using System.Collections.ObjectModel;
using System.Text;

namespace Bead;

/// <summary>One value of a family, under the labels that tell it from the family's others.</summary>
public sealed record MetricSample
{
    /// <summary>Any double for a gauge, NaN and the infinities among them; a counter's is 0 or more.</summary>
    public required double Value { get; init; }

    /// <summary>A string for each label its family declares, by the label's name; none by default.</summary>
    public IReadOnlyDictionary<string, string> Labels { get; init; } = ReadOnlyDictionary<string, string>.Empty;
}

/// <summary>
/// A family's samples as the application reads them for one exposition. A value it no longer knows is a
/// sample it leaves out, so its series ends there instead of repeating an old value.
/// </summary>
public sealed record MetricReading
{
    /// <summary>The family, declared by the registry the reading is handed to.</summary>
    public required MetricFamily Family { get; init; }

    // ! never an IEnumerable: a query would read the application's state again as the text is written, past
    // the lock or the snapshot the reading was made under
    /// <summary>Its samples, a list read whole as the application reads its state, and left as it is until the text is written.</summary>
    public required IReadOnlyList<MetricSample> Samples { get; init; }
}

/// <summary>What a registry writes its application's samples by.</summary>
internal interface IMetricReadings
{
    /// <summary>
    /// Reads every sample of <paramref name="readings"/>, then hands their families to
    /// <paramref name="writer"/>, and after them how many samples were left out of each family handed. A reading of a
    /// family the registry did not declare is an <see cref="ArgumentException"/>.
    /// </summary>
    void Write(IReadOnlyList<MetricReading> readings, IExpositionWriter writer);
}

/// <summary>
/// What an application hands to an exposition (spec/debugging.md, 12.8): its samples, a family at a time,
/// and which of them the exposition leaves out (12.9).
/// </summary>
internal sealed class MetricReadings : IMetricReadings
{
    private readonly IMetricFamilies _families;

    /// <summary>The readings of a registry's application, of the families that <paramref name="families"/> declared.</summary>
    internal MetricReadings(IMetricFamilies families)
    {
        _families = families;
    }

    private static readonly FamilyHead LeftOut = new()
    {
        Name = "bead_exposition_samples_left_out",
        Type = MetricFamilies.Gauge,
        Help = "Samples handed for a family that this exposition leaves out.",
    };

    // a family's samples taken for one exposition
    private sealed class Taken
    {
        // each series taken, its name and its labels as they are written
        public HashSet<string> Series { get; } = new(StringComparer.Ordinal);

        public StringBuilder Lines { get; } = new();

        public int LeftOut { get; private set; }

        public void Take(MetricReading reading, IExpositionWriter writer)
        {
            foreach (var sample in reading.Samples)
            {
                // ! asked of the sample itself: a caller outside the nullable analysis can give null for one it
                // did not find. `>=` leaves out NaN
                if (sample is { Value: var value }
                    && (!reading.Family.IsCounter || value >= 0)
                    && LabelsOf(reading.Family, sample.Labels ?? ReadOnlyDictionary<string, string>.Empty) is { } labels
                    && writer.SeriesOf(reading.Family.Name, labels) is var series
                    && Series.Add(series))
                {
                    Lines.Append(writer.LineOf(series, value));
                }
                else
                {
                    LeftOut += 1;
                }
            }
        }
    }

    // helpers

    // a sample's labels in the order its family declares them; none when they are not its family's
    private static List<(string Name, string Value)>? LabelsOf(MetricFamily family, IReadOnlyDictionary<string, string> labels)
    {
        if (labels.Count != family.LabelNames.Count)
        {
            return null;
        }

        var pairs = new List<(string Name, string Value)>(labels.Count);

        foreach (var name in family.LabelNames)
        {
            if (!labels.TryGetValue(name, out var value) || value is null)
            {
                return null;
            }

            pairs.Add((name, value));
        }

        return pairs;
    }

    // definition

    /// <inheritdoc/>
    public void Write(IReadOnlyList<MetricReading> readings, IExpositionWriter writer)
    {
        var read = new Dictionary<MetricFamily, Taken>();

        foreach (var reading in readings)
        {
            var family = reading.Family;

            if (!_families.Declared(family))
            {
                throw new ArgumentException($"the metrics registry is handed samples of {DebugFilter.QuotedOf(family.Name)}, a family it did not declare");
            }

            if (!read.TryGetValue(family, out var taken))
            {
                taken = new Taken();
                read.Add(family, taken);
            }

            taken.Take(reading, writer);
        }

        foreach (var (family, taken) in read)
        {
            writer.Write(family.Head, (text) =>
            {
                text.Append(taken.Lines);
            });
        }

        writer.Write(LeftOut, (text) =>
        {
            foreach (var (family, taken) in read.OrderBy((entry) =>
            {
                return entry.Key.Name;
            }, StringComparer.Ordinal))
            {
                text.Append(writer.LineOf(writer.SeriesOf(LeftOut.Name, [("family", family.Name)]), taken.LeftOut));
            }
        });
    }
}
