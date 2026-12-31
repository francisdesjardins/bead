using System.Reflection;

namespace Bead.Tests;

/// <summary>
/// <see cref="GeneratedCode"/>: the twin of the TypeScript side's <c>generated-code.test.ts</c>, each
/// telling its own runtime's numbers.
/// </summary>
public sealed class GeneratedCodeTests
{
    // * as a generated file names it: a private constant of the runtime's, which an older runtime lacks
    private const bool Supports = GeneratedCode.SupportsVersion12;
    private const bool SupportsServices = GeneratedCode.SupportsVersion11;

    // a service file's that holds an admission of several rules
    private const bool SupportsSeveral = GeneratedCode.SupportsVersion13;

    // what a wiring names beyond a client that connects
    private const bool SupportsReports = GeneratedCode.SupportsVersion14;

    // the procedures a server's transports take, which a served file alone names
    private const bool SupportsServed = GeneratedCode.SupportsVersion8;

    // the route table's, which calls no codec
    private const bool SupportsRoutes = GeneratedCode.SupportsVersion5;

    // the route table's that gives a failure its HTTP status
    private const bool SupportsStatuses = GeneratedCode.SupportsVersion15;

    [Fact]
    public void Holds_the_constants_of_the_contracts_this_runtime_supports_5_8_11_12_13_14_and_15_and_no_other()
    {
        Assert.True(Supports);
        Assert.True(SupportsServices);
        Assert.True(SupportsSeveral);
        Assert.True(SupportsReports);
        Assert.True(SupportsServed);
        Assert.True(SupportsRoutes);
        Assert.True(SupportsStatuses);

        // * 4, 6, 7, 9 and 10 go: code that names one needs a form this runtime no longer has
        Assert.Equal(
            ["SupportsVersion11", "SupportsVersion12", "SupportsVersion13", "SupportsVersion14", "SupportsVersion15", "SupportsVersion5", "SupportsVersion8"],
            typeof(GeneratedCode).GetFields(BindingFlags.Public | BindingFlags.Static).Select((field) =>
            {
                return field.Name;
            }).Order(StringComparer.Ordinal));
    }
}
