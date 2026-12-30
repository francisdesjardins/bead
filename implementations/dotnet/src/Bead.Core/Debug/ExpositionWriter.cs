using System.Text;

namespace Bead;

/// <summary>A family as its group opens: its name, its type and its help.</summary>
internal readonly record struct FamilyHead
{
    /// <summary>Its name, by which the exposition orders it.</summary>
    public required string Name { get; init; }

    /// <summary>Its type, as <c># TYPE</c> writes it.</summary>
    public required string Type { get; init; }

    /// <summary>Its help, as it was given.</summary>
    public required string Help { get; init; }
}

/// <summary>What writes an exposition's families, each handed whole.</summary>
internal interface IExpositionWriter
{
    /// <summary>
    /// Takes a family, whose series' lines <paramref name="lines"/> appends as the text is asked
    /// for; one that appends none is not written.
    /// </summary>
    void Write(FamilyHead head, Action<StringBuilder> lines);

    /// <summary>A series as it is written, which tells it from another: its name, and its labels in their order.</summary>
    string SeriesOf(string name, IReadOnlyList<(string Name, string Value)> labels);

    /// <summary>A series' line, its line feed with it, its value an application's.</summary>
    string LineOf(string series, double value);

    /// <summary>The text of every family taken, in the order of their names; empty when none holds a series.</summary>
    string Text();
}

/// <summary>
/// The Prometheus text format 0.0.4, as spec/debugging.md section 12 writes it: Bead's own families
/// and an application's go through the one writer here, which knows neither.
/// </summary>
internal sealed class ExpositionWriter : IExpositionWriter
{
    // what a lone surrogate is written as: U+FFFD, REPLACEMENT CHARACTER
    private const char Replacement = (char)0xFFFD;

    private readonly List<(FamilyHead Head, Action<StringBuilder> Lines)> _families = [];

    // helpers

    // a text as 0.0.4 writes it (12.4): a backslash and a line feed escaped, a quote where the text is
    // quoted, and a lone surrogate written U+FFFD, as spec 7.4 writes a detail
    private static string Escaped(string text, bool isQuoted)
    {
        var written = new StringBuilder(text.Length);

        for (var index = 0; index < text.Length; index += 1)
        {
            var character = text[index];

            if (char.IsHighSurrogate(character) && index + 1 < text.Length && char.IsLowSurrogate(text[index + 1]))
            {
                written.Append(character).Append(text[index + 1]);
                index += 1;

                continue;
            }

            if (character == '\\' || (isQuoted && character == '"'))
            {
                written.Append('\\').Append(character);
            }
            else if (character == '\n')
            {
                written.Append("\\n");
            }
            else
            {
                written.Append(char.IsSurrogate(character) ? Replacement : character);
            }
        }

        return written.ToString();
    }

    // an application's value (12.5): ECMAScript's own string for a finite double, else 0.0.4's word for it
    private static string NumberOf(double value)
    {
        return value switch
        {
            double.NaN => "NaN",
            double.PositiveInfinity => "+Inf",
            double.NegativeInfinity => "-Inf",
            _ => Payloads.NumberText(value),
        };
    }

    // definition

    /// <summary>A label's value as 0.0.4 writes one.</summary>
    internal static string LabelValueOf(string value)
    {
        return Escaped(value, true);
    }

    /// <inheritdoc/>
    public void Write(FamilyHead head, Action<StringBuilder> lines)
    {
        _families.Add((head, lines));
    }

    /// <inheritdoc/>
    public string SeriesOf(string name, IReadOnlyList<(string Name, string Value)> labels)
    {
        return labels.Count == 0 ? name : $"{name}{{{string.Join(',', labels.Select((label) =>
        {
            return $"{label.Name}=\"{LabelValueOf(label.Value)}\"";
        }))}}}";
    }

    /// <inheritdoc/>
    public string LineOf(string series, double value)
    {
        return $"{series} {NumberOf(value)}\n";
    }

    /// <inheritdoc/>
    public string Text()
    {
        var text = new StringBuilder();

        foreach (var (head, lines) in _families.OrderBy((family) =>
        {
            return family.Head.Name;
        }, StringComparer.Ordinal))
        {
            var opened = text.Length;

            text.Append("# HELP ").Append(head.Name).Append(' ').Append(Escaped(head.Help, false)).Append('\n');
            text.Append("# TYPE ").Append(head.Name).Append(' ').Append(head.Type).Append('\n');

            var empty = text.Length;

            lines(text);

            if (text.Length == empty)
            {
                text.Length = opened;
            }
        }

        return text.ToString();
    }
}
