using System.Reflection;

namespace Bead.Tests;

/// <summary>
/// <see cref="GeneratedCode"/>: the twin of the TypeScript side's <c>generated-code.test.ts</c>, each
/// telling its own runtime's numbers.
/// </summary>
public sealed class GeneratedCodeTests
{
    // * as a generated file names it: a private constant of the runtime's, which an older runtime lacks
    private const bool Supports = GeneratedCode.SupportsVersion7;

    // the procedures a server's transports take, which a served file alone names, beside it
    private const bool SupportsServed = GeneratedCode.SupportsVersion8;

    // the factories and option types a wiring alone names, beside it
    private const bool SupportsWiring = GeneratedCode.SupportsVersion9;

    // a file that holds no command, which conforms through this runtime as it did, beside it
    private const bool SupportsWithoutCommands = GeneratedCode.SupportsVersion6;

    // the route table's, which calls no codec, beside them
    private const bool SupportsRoutes = GeneratedCode.SupportsVersion5;

    // a client's dispose that closes its transport once its router's own dispose ran, beside them
    private const bool SupportsClientDispose = GeneratedCode.SupportsVersion10;

    [Fact]
    public void Holds_the_constants_of_the_contracts_this_runtime_supports_5_6_7_8_9_and_10_and_no_other()
    {
        Assert.True(Supports);
        Assert.True(SupportsServed);
        Assert.True(SupportsWiring);
        Assert.True(SupportsClientDispose);
        Assert.True(SupportsWithoutCommands);
        Assert.True(SupportsRoutes);

        // * 4 goes: code that names it reads a required field unset, which no longer conforms
        Assert.Equal(
            ["SupportsVersion10", "SupportsVersion5", "SupportsVersion6", "SupportsVersion7", "SupportsVersion8", "SupportsVersion9"],
            typeof(GeneratedCode).GetFields(BindingFlags.Public | BindingFlags.Static).Select((field) =>
            {
                return field.Name;
            }).Order(StringComparer.Ordinal));
    }
}
