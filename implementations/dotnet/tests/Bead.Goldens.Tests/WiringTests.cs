using System.Globalization;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

namespace Bead.Goldens.Tests;

/// <summary>
/// The goldens' wired output, <c>wiring/</c>, compiled with a consumer's use of it (decision 0058):
/// its records and its options are sealed classes of <c>required</c> members, so a record of
/// resolvers missing one, and options missing a transport, do not compile (CS9035). The twin of the
/// TypeScript target's type-check of <c>use-wiring.ts</c>, in <c>typescript.test.ts</c>, and of the
/// Rust side's E0063, in <c>bead-goldens</c>.
/// </summary>
public sealed class WiringTests
{
    // constants

    // C#'s refusal of an object initializer that sets no required member
    private const string RequiredMissing = "CS9035";

    // the goldens as Bead.Goldens compiles them, which this compilation compiles itself
    private const string GoldensAssembly = "Bead.Goldens.dll";

    // ! the SDK's implicit usings, which a project of Microsoft.NET.Sdk holds unless it turns them off
    private const string ImplicitUsings = """
        global using global::System;
        global using global::System.Collections.Generic;
        global using global::System.IO;
        global using global::System.Linq;
        global using global::System.Net.Http;
        global using global::System.Threading;
        global using global::System.Threading.Tasks;
        """;

    // a record of resolvers whole, and options with every transport
    private const string Whole = """
        using Bead.Stations.V1;

        namespace Consumer;

        public static class UseWiring
        {
            public static StationResolvers Resolvers()
            {
                return new StationResolvers { Report = null!, Watch = null! };
            }

            public static BeadWiringTransports Transports(BeadWiringServerTransports server, BeadWiringClientTransports client)
            {
                return new BeadWiringTransports { Server = server, Client = client };
            }
        }
        """;

    // helpers

    // what Roslyn reports of the goldens' wired output and `consumer`, compiled together against
    // what this program runs on, as a consumer's build references it
    private static List<Diagnostic> DiagnosticsOf(string consumer)
    {
        var goldens = Directory.GetFiles(Path.Combine(AppContext.BaseDirectory, "Golden", "wiring"), "*.cs", SearchOption.AllDirectories);
        var parsing = new CSharpParseOptions(LanguageVersion.Latest);
        var trees = goldens.Select((path) =>
        {
            return CSharpSyntaxTree.ParseText(File.ReadAllText(path), parsing, path, cancellationToken: TestContext.Current.CancellationToken);
        })
            .Append(CSharpSyntaxTree.ParseText(consumer, parsing, "UseWiring.cs", cancellationToken: TestContext.Current.CancellationToken))
            .Append(CSharpSyntaxTree.ParseText(ImplicitUsings, parsing, "GlobalUsings.g.cs", cancellationToken: TestContext.Current.CancellationToken));
        var references = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
            .Split(Path.PathSeparator)
            .Where((path) =>
            {
                return Path.GetFileName(path) != GoldensAssembly;
            })
            .Select((path) =>
            {
                return MetadataReference.CreateFromFile(path);
            });
        var compilation = CSharpCompilation.Create(
            "Consumer",
            trees,
            references,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, nullableContextOptions: NullableContextOptions.Enable));

        return compilation.GetDiagnostics(TestContext.Current.CancellationToken)
            .Where((diagnostic) =>
            {
                return diagnostic.Severity == DiagnosticSeverity.Error;
            })
            .ToList();
    }

    // definition

    [Fact]
    public void A_wiring_refuses_a_record_missing_a_resolver_and_options_missing_a_transport()
    {
        // * the whole record and every transport compile
        Assert.Empty(DiagnosticsOf(Whole).Select((diagnostic) =>
        {
            return diagnostic.ToString();
        }));

        // * each left out, beside the other: each refused, by its missing member
        var refused = DiagnosticsOf(Whole
            .Replace("Report = null!, Watch = null!", "Report = null!", StringComparison.Ordinal)
            .Replace("Server = server, Client = client", "Server = server", StringComparison.Ordinal));
        var messages = refused.Select((diagnostic) =>
        {
            return diagnostic.GetMessage(CultureInfo.InvariantCulture);
        }).ToList();

        Assert.Equal([RequiredMissing, RequiredMissing], refused.Select((diagnostic) =>
        {
            return diagnostic.Id;
        }));
        Assert.Contains(messages, (message) =>
        {
            return message.Contains("StationResolvers.Watch", StringComparison.Ordinal);
        });
        Assert.Contains(messages, (message) =>
        {
            return message.Contains("BeadWiringTransports.Client", StringComparison.Ordinal);
        });
    }
}
