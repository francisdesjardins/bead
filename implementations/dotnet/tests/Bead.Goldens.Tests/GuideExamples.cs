using System.Globalization;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Bead.Goldens.Tests;

public sealed partial class ReadmeTests
{
    private const string Cookbook = "docs/guides/cookbook-realtime.md";
    private const string GettingStarted = "docs/guides/getting-started.md";

    private const string GuideUsings = """
        global using Bead;
        global using Bead.Transport.WebSockets;
        global using Hello.V1;
        global using Microsoft.AspNetCore.Builder;
        global using Microsoft.AspNetCore.Hosting;
        global using Microsoft.AspNetCore.Http;
        global using Microsoft.Extensions.DependencyInjection;
        global using Microsoft.Extensions.Hosting;
        global using Microsoft.Extensions.Logging;
        global using System.Text.Json;
        """;

    private const string OfficeContext = """
        global using Office.V1;
        global using OfficeServer;

        namespace OfficeServer
        {
            internal sealed record Account(string[] Roles);
            internal interface IAccounts
            {
                Task<Account?> Find(string name, string password);
            }

            internal static class OfficeResolversOf
            {
                internal static ServiceServerOptions<OfficeProcedures> ServerOptions(Dependencies dependencies)
                {
                    throw new NotSupportedException();
                }

                internal static OfficeResolvers Of(Dependencies dependencies, OfficeOutbound office)
                {
                    throw new NotSupportedException();
                }
            }
        }
        """;

    // The verifier's package is application-owned. Only its result flows into Bead.
    private const string AccessTokenContext = """
        internal sealed record JsonWebToken(string EncodedPayload);
        internal sealed record ValidationResult(bool IsValid, JsonWebToken SecurityToken);
        internal sealed class Configuration
        {
            public Task GetBaseConfigurationAsync(CancellationToken cancellationToken)
            {
                return Task.CompletedTask;
            }
        }
        internal sealed record Parameters(Configuration ConfigurationManager);
        internal sealed class TokenHandler
        {
            public Task<ValidationResult> ValidateTokenAsync(string token, Parameters parameters)
            {
                throw new NotSupportedException();
            }
        }
        internal static class Base64UrlEncoder
        {
            public static byte[] DecodeBytes(string payload)
            {
                throw new NotSupportedException();
            }
        }
        internal sealed class Tokens
        {
            public Task<string> Current(bool refresh, CancellationToken cancellationToken)
            {
                throw new NotSupportedException();
            }
        }
        """;

    private static IEnumerable<string> CompileGuide(string guide, List<Block> blocks, MetadataReference[] references)
    {
        var service = guide == Cookbook ? "Office" : "Station";
        var generated = CSharpCompilation.Create(service,
            GuideSources(service).Append(Parse(ConsumerTests.ImplicitUsings)), references,
            Application.WithOutputKind(OutputKind.DynamicallyLinkedLibrary));
        var guideReferences = references.Append(generated.ToMetadataReference()).ToArray();

        if (guide == GettingStarted)
        {
            // The guide's five files make an application together. Each keeps its own imports.
            var host = CSharpCompilation.Create("StationHost",
                blocks.Select(block =>
                {
                    return GuideBlock(guide, block);
                }).Append(Parse(ConsumerTests.ImplicitUsings)), guideReferences, Application);
            return Diagnostics(host, guide, blocks[0].Line);
        }

        var dependencies = blocks.Single(block =>
        {
            return block.Code.StartsWith("/// <summary>What the resolvers are given.", StringComparison.Ordinal);
        });
        var roles = blocks.Single(block =>
        {
            return block.Code.StartsWith("// Roles.cs", StringComparison.Ordinal);
        });
        var hello = GuideSources("Hello").ToArray();

        return blocks.SelectMany(block =>
        {
            var (before, after) = CookbookContext(block.Code);
            var example = GuideBlock(guide, block, (before, after));
            var root = (CompilationUnitSyntax)example.GetRoot(TestContext.Current.CancellationToken);
            var options = root.Members.OfType<GlobalStatementSyntax>().Any()
                ? Application
                : Application.WithOutputKind(OutputKind.DynamicallyLinkedLibrary);
            List<SyntaxTree> sources =
            [
                Parse(ConsumerTests.ImplicitUsings),
                Parse(GuideUsings + (block.Code.StartsWith("using System.Collections.Concurrent;", StringComparison.Ordinal) ? "" : "\nglobal using Hello.Resolvers.Hello;")),
                Parse(OfficeContext),
                Parse(AccessTokenContext),
                example,
                .. hello,
            ];
            if (block != dependencies)
            {
                sources.Add(GuideBlock(guide, dependencies, ("namespace OfficeServer;", "")));
            }
            if (block != roles)
            {
                sources.Add(GuideBlock(guide, roles));
            }
            if (block.Code.StartsWith("// * Bead opens no port", StringComparison.Ordinal))
            {
                var program = Parse(ReadGuideBlock(GettingStarted, "using System.Text.Json;"));
                var hostedService = program.GetRoot(TestContext.Current.CancellationToken).DescendantNodes()
                    .OfType<ClassDeclarationSyntax>().Single(type =>
                    {
                        return type.Identifier.ValueText == "StationSocket";
                    });
                sources.Add(Parse(hostedService.ToFullString()));
            }

            var app = CSharpCompilation.Create("CookbookExample", sources, guideReferences, options);
            return Diagnostics(app, guide, block.Line);
        });
    }

    private static IEnumerable<SyntaxTree> GuideSources(string service)
    {
        var folder = Path.Combine(AppContext.BaseDirectory, "GuideSources", service);
        return Directory.EnumerateFiles(folder, "*.cs", SearchOption.AllDirectories).Select(path =>
        {
            return Parse(File.ReadAllText(path));
        });
    }

    private static string ReadGuideBlock(string guide, string start)
    {
        string path = Path.Combine(AppContext.BaseDirectory, "Readmes", guide);
        return ReadBlocks(path, guide).Single(block =>
        {
            return block.Code.StartsWith(start, StringComparison.Ordinal);
        }).Code;
    }

    private static SyntaxTree GuideBlock(string guide, Block block, (string Before, string After) context = default)
    {
        return Parse($"{context.Before}\n#line {block.Line} \"{guide}\"\n{block.Code}\n#line default\n{context.After}");
    }

    private static IEnumerable<string> Diagnostics(CSharpCompilation app, string document, int line)
    {
        return app.GetDiagnostics(TestContext.Current.CancellationToken).Where(diagnostic =>
        {
            return diagnostic.Severity == DiagnosticSeverity.Error;
        }).Select(diagnostic =>
        {
            var span = diagnostic.Location.GetMappedLineSpan();
            var where = span.Path == document ? span.StartLinePosition.Line + 1 : line;
            return $"{document}:{where}: {diagnostic.Id}: {diagnostic.GetMessage(CultureInfo.InvariantCulture)}";
        });
    }

    private static (string Before, string After) CookbookContext(string code)
    {
        return code.Split('\n', 2)[0] switch
        {
            "var server = new Server<string>(serverTransport, new ServerOptions" =>
                ("""
                    var serverTransport = new MemoryTransportServer();
                    var clientTransport = new WebSocketTransportClient();
                    const string audience = "office";
                    var parameters = new Parameters(new Configuration());
                    var handler = new TokenHandler();
                    var tokens = new Tokens();
                    """, ""),
            "    public static ServerOptions Options(JsonElement jwk, MetricsRegistry metrics)" or
            "    public static AdmissionHook Operators()" => ("internal static class Recipe {", "}"),
            "    public static ServiceServerOptions<HelloProcedures> ServerOptions(Dependencies dependencies)" =>
                ("namespace Hello;\ninternal static class Recipe {", "}"),
            "/// <summary>What the resolvers are given.</summary>" => ("namespace OfficeServer;", ""),
            "// Program.cs, in the wiring's services" =>
                ("IAccounts accounts = default!;\nvar services = new Office.V1.BeadWiringServices<Account> {", "};"),
            "return async (request, response) =>" =>
                code.Contains("OfficeFailures.SignIn", StringComparison.Ordinal)
                    ? ("internal static class Recipe {\nstatic ServiceResolverCallback<SignInRequest, SignInResponse, OfficeFailures.SignIn> Of(Dependencies dependencies) {", "} }")
                    : ("internal static class Recipe {\nstatic ServiceResolverCallback<SignOutRequest, SignOutResponse, NoFailure> Of(Dependencies dependencies) {", "} }"),
            "await office.Notify.MessagePosted(message); // every subscriber" =>
                ("OfficeOutbound office = default!;\nMessage message = default!;\nvar connectionHandle = \"operator\";\nvar room = new { Handles = new[] { connectionHandle } };", ""),
            "// Resolvers/OfficeResolversOf.cs: the hook the .proto names" =>
                ("var admissions = new OfficeAdmissions {", "};"),
            "await office.Notify.OrderChanged(order, new NotifyOptions" =>
                ("OfficeOutbound office = default!;\nOrder order = default!;", ""),
            "Roles.Withdraw(jti);" =>
                ("Server<string> server = default!;\nconst string jti = \"id\", issuer = \"issuer\", sub = \"subject\";", ""),
            "server.Transport.Close += (_, connectionHandle) =>" =>
                ("WebSocketServer<string> server = default!;\nHello.Dependencies dependencies = default!;", ""),
            "var notify = new HelloNotifiers" =>
                ("HelloServer hello = default!;\nHello.Dependencies dependencies = default!;", ""),
            "// * Bead opens no port for its metrics: the application serves the registry's text where it likes" =>
                ("var metrics = new MetricsRegistry();\nWebSocketServer<string> server = default!;", ""),
            "application.MapGet(\"/metrics\", async () =>" or
            "// * declared once, as the application starts, under its own names: bead_ and rpc_ are Bead's" =>
                ("WebApplication application = default!;\nvar metrics = new MetricsRegistry();\nWebSocketServer<string> server = default!;", ""),
            "// the transport's gauges, beside the metrics: messageBytes is what messages partway hold, under" =>
                ("WebSocketServer<string> server = default!;", ""),
            "var sources = new DebugSources();" =>
                ("WebSocketServer<string> server = default!;\nvar metrics = new MetricsRegistry();\nconst string token = \"\";", ""),
            _ => ("", ""),
        };
    }
}
