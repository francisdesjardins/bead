namespace Bead.Tests;

/// <summary>
/// How a family an application declares is refused, in a sentence of the C# side's own.
/// <c>spec/metrics.json</c> holds each reason, and the order they are asked in.
/// </summary>
public sealed class MetricFamiliesTests
{
    // debugging 7.8
    [Fact]
    public void Refuses_a_family_as_it_is_declared_in_a_sentence_that_names_it_its_labels_and_its_reason_declaring_nothing()
    {
        var registry = new MetricsRegistry();
        var lost = Assert.Throws<ArgumentException>(() =>
        {
            registry.DeclareCounter("app_\"lost\"", new MetricFamilyOptions { Help = "What was lost.", LabelNames = ["queue"] });
        });
        var labelled = Assert.Throws<ArgumentException>(() =>
        {
            registry.DeclareGauge("app_waiting", new MetricFamilyOptions { Help = "What waits.", LabelNames = ["le"] });
        });

        Assert.Equal("the metrics registry is given the counter \"app_\\\"lost\\\"\", its labels [\"queue\"]: not a family name", lost.Message);
        Assert.Equal("the metrics registry is given the gauge \"app_waiting\", its labels [\"le\"]: not a label name", labelled.Message);

        var waiting = registry.DeclareGauge("app_waiting", new MetricFamilyOptions { Help = "What waits." });

        Assert.Contains(
            "# HELP app_waiting What waits.\n# TYPE app_waiting gauge\napp_waiting 1\n",
            registry.Exposition([new MetricReading { Family = waiting, Samples = [new MetricSample { Value = 1 }] }]).Text,
            StringComparison.Ordinal);
    }

    // debugging 7.8
    [Fact]
    public void Refuses_a_family_whose_help_or_one_of_whose_labels_is_null()
    {
        var registry = new MetricsRegistry();
        var unsaid = Assert.Throws<ArgumentException>(() =>
        {
            registry.DeclareGauge("app_waiting", new MetricFamilyOptions { Help = null! });
        });
        var unnamed = Assert.Throws<ArgumentException>(() =>
        {
            registry.DeclareGauge("app_waiting", new MetricFamilyOptions { Help = "What waits.", LabelNames = ["queue", null!] });
        });

        Assert.Equal("the metrics registry is given the gauge \"app_waiting\", its labels []: no help", unsaid.Message);
        Assert.Equal("the metrics registry is given the gauge \"app_waiting\", its labels [\"queue\",null]: not a label name", unnamed.Message);
    }

    [Fact]
    public void Keeps_the_labels_a_family_was_declared_with_whatever_becomes_of_the_list_it_was_given()
    {
        var registry = new MetricsRegistry();
        List<string> labelNames = ["queue"];
        var waiting = registry.DeclareGauge("app_waiting", new MetricFamilyOptions { Help = "What waits.", LabelNames = labelNames });

        labelNames.Add("at");

        var sample = new MetricSample { Value = 1, Labels = new Dictionary<string, string> { ["queue"] = "a" } };

        Assert.Contains(
            "app_waiting{queue=\"a\"} 1\n",
            registry.Exposition([new MetricReading { Family = waiting, Samples = [sample] }]).Text,
            StringComparison.Ordinal);
    }
}
