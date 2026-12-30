using System.Globalization;

namespace Bead.Tests;

/// <summary>
/// What an exposition does with the samples an application hands it, past what <c>spec/metrics.json</c>
/// plays on every side.
/// </summary>
public sealed class MetricReadingsTests
{
    // helpers

    private static MetricSample Labelled(string label, string value)
    {
        return new MetricSample { Value = 1, Labels = new Dictionary<string, string> { [label] = value } };
    }

    private static MetricReading Of(MetricFamily family, params IReadOnlyList<MetricSample> samples)
    {
        return new MetricReading { Family = family, Samples = samples };
    }

    // definition

    // debugging 7.9
    [Fact]
    public void Keeps_nothing_of_the_samples_handed_to_an_exposition()
    {
        var registry = new MetricsRegistry();
        var reachable = registry.DeclareGauge("sector_reachable", new MetricFamilyOptions { Help = "Whether the sector answers.", LabelNames = ["sector"] });

        string[] LinesOf(params string[] sectors)
        {
            return [.. registry.Exposition([Of(reachable, [.. sectors.Select((sector) =>
            {
                return Labelled("sector", sector);
            })])]).Text.Split('\n').Where((line) =>
            {
                return line.StartsWith("sector_reachable{", StringComparison.Ordinal);
            })];
        }

        Assert.Equal(["sector_reachable{sector=\"north\"} 1", "sector_reachable{sector=\"south\"} 1"], LinesOf("north", "south"));
        Assert.Equal(["sector_reachable{sector=\"south\"} 1"], LinesOf("south"));
        Assert.Equal("", registry.Exposition().Text);
    }

    // debugging 7.9
    [Fact]
    public void Writes_every_series_of_a_family_whatever_ceiling_its_registry_has_on_procedures()
    {
        var registry = new MetricsRegistry(new MetricsRegistryOptions { MaximumProcedures = 1 });
        var alarm = registry.DeclareGauge("sector_alarm", new MetricFamilyOptions { Help = "An alarm.", LabelNames = ["id"] });
        var text = registry.Exposition([Of(alarm, [.. Enumerable.Range(0, 1_026).Select((id) =>
        {
            return Labelled("id", id.ToString(CultureInfo.InvariantCulture));
        })])]).Text;

        Assert.Equal(1_026, text.Split('\n').Count((line) =>
        {
            return line.StartsWith("sector_alarm{", StringComparison.Ordinal);
        }));
        Assert.Contains("bead_exposition_samples_left_out{family=\"sector_alarm\"} 0\n", text, StringComparison.Ordinal);
    }

    // debugging 12.8
    [Fact]
    public void Refuses_a_reading_of_a_family_another_registry_declared_naming_it()
    {
        var options = new MetricFamilyOptions { Help = "What waits." };
        var registry = new MetricsRegistry();
        var elsewhere = new MetricsRegistry().DeclareGauge("app_waiting", options);

        registry.DeclareGauge("app_waiting", options);

        var refusal = Assert.Throws<ArgumentException>(() =>
        {
            registry.Exposition([Of(elsewhere, new MetricSample { Value = 1 })]);
        });

        Assert.Equal("the metrics registry is handed samples of \"app_waiting\", a family it did not declare", refusal.Message);
    }

    // debugging 12.4
    [Fact]
    public void Writes_a_lone_surrogate_in_a_help_and_in_a_labels_value_as_U_FFFD_and_leaves_out_the_second_of_two_samples_it_makes_one()
    {
        var registry = new MetricsRegistry();
        var waiting = registry.DeclareGauge("app_waiting", new MetricFamilyOptions { Help = "What \uD800 waits.", LabelNames = ["queue"] });
        string[] queues = ["a\uD800", "a\uDC00", "a\U0001F331"];

        Assert.Equal(
            [
                "# HELP app_waiting What \uFFFD waits.",
                "# TYPE app_waiting gauge",
                "app_waiting{queue=\"a\uFFFD\"} 1",
                "app_waiting{queue=\"a\U0001F331\"} 1",
                "# HELP bead_exposition_samples_left_out Samples handed for a family that this exposition leaves out.",
                "# TYPE bead_exposition_samples_left_out gauge",
                "bead_exposition_samples_left_out{family=\"app_waiting\"} 1",
                "",
            ],
            registry.Exposition([Of(waiting, [.. queues.Select((queue) =>
            {
                return Labelled("queue", queue);
            })])]).Text.Split('\n'));
    }

    // debugging 12.9
    [Fact]
    public void Leaves_out_and_counts_a_sample_that_is_null_or_whose_labels_or_one_of_them_are_and_writes_the_others()
    {
        var registry = new MetricsRegistry();
        var waiting = registry.DeclareGauge("app_waiting", new MetricFamilyOptions { Help = "What waits.", LabelNames = ["queue"] });
        var idle = registry.DeclareGauge("app_idle", new MetricFamilyOptions { Help = "A family that has no label." });
        var unlabelled = new MetricSample { Value = 1, Labels = null! };
        var lines = registry.Exposition([Of(waiting, Labelled("queue", null!), unlabelled, null!, Labelled("queue", "a")), Of(idle, unlabelled)]).Text.Split('\n').Where((line) =>
        {
            return line.Length > 0 && line[0] != '#';
        });

        Assert.Equal(
            [
                "app_idle 1",
                "app_waiting{queue=\"a\"} 1",
                "bead_exposition_samples_left_out{family=\"app_idle\"} 0",
                "bead_exposition_samples_left_out{family=\"app_waiting\"} 3",
            ],
            lines);
    }
}
