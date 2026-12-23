using Bead.Analyzers;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Diagnostics;

namespace Bead.Goldens.Tests;

/// <summary>BEAD001, which every project of <c>src</c> builds under: no null-forgiving operator (decision 0007).</summary>
public sealed class NullForgivingTests
{
    [Theory]
    [InlineData("value!", 1)]
    [InlineData("value!.Length + (value!).Length", 2)]
    [InlineData("null!", 1)]
    [InlineData("value! /* checked above */", 1)]
    [InlineData("!ready", 0)]
    [InlineData("ready != false", 0)]
    [InlineData("\"value!\" /* value! */", 0)]
    public async Task Refuses_each_null_forgiving_operator_and_nothing_else(string expression, int count)
    {
        var source = $"class Source {{ object Read(string? value, bool ready) {{ return {expression}; }} }}";
        var tree = CSharpSyntaxTree.ParseText(source, cancellationToken: TestContext.Current.CancellationToken);
        var found = await CSharpCompilation.Create("Source", [tree])
            .WithAnalyzers([new NullForgivingAnalyzer()])
            .GetAnalyzerDiagnosticsAsync(TestContext.Current.CancellationToken);

        Assert.Equal(count, found.Length);
        Assert.All(found, (each) =>
        {
            Assert.Equal("BEAD001", each.Id);
            Assert.Equal("!", source.Substring(each.Location.SourceSpan.Start, each.Location.SourceSpan.Length));
        });
    }
}
