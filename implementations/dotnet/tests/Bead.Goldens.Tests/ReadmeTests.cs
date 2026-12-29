using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Bead.Goldens.Tests;

/// <summary>Compiles each C# README block as an application using the public assemblies.</summary>
public sealed partial class ReadmeTests
{
    private const string DotnetReadme = "implementations/dotnet/README.md";

    private static readonly CSharpParseOptions Parsing = new(LanguageVersion.Latest);
    private static readonly CSharpCompilationOptions Application = new(
        OutputKind.ConsoleApplication, nullableContextOptions: NullableContextOptions.Enable);

    private static readonly string[] Libraries =
    [
        "Bead.Core",
        "Bead.Protobuf",
        "Bead.Transcoding",
        "Bead.Transcoding.Http",
        "Bead.Transport.Amqp",
        "Bead.Transport.Http",
        "Bead.Transport.Mqtt",
        "Bead.Transport.WebSockets",
        "Google.Protobuf",
    ];

    [GeneratedRegex(@"^ {0,3}(?<fence>\x60{3,}|~{3,})[ \t]*(?<language>[^ \t]*)")]
    private static partial Regex Fence();

    [Theory]
    [InlineData(DotnetReadme)]
    [InlineData("builder/README.md")]
    [InlineData("examples/hello/README.md")]
    [InlineData(Cookbook)]
    [InlineData(GettingStarted)]
    public void The_CSharp_examples_in_the_document_compile(string readme)
    {
        var path = Path.Combine(AppContext.BaseDirectory, "Readmes", readme);
        var blocks = ReadBlocks(path, readme);
        var references = References(readme);
        Assert.NotEmpty(blocks);
        var errors = readme is Cookbook or GettingStarted
            ? CompileGuide(readme, blocks, references)
            : blocks.SelectMany(block =>
            {
                return Compile(readme, block, references);
            });
        var failures = errors.ToArray();
        Assert.True(failures.Length == 0, string.Join('\n', failures));
    }

    private static List<Block> ReadBlocks(string path, string document)
    {
        var lines = File.ReadAllLines(path);
        var blocks = new List<Block>();

        for (var index = 0; index < lines.Length; index++)
        {
            var opening = Fence().Match(lines[index]);
            if (!opening.Success)
            {
                continue;
            }

            var fence = opening.Groups["fence"].Value;
            var start = index + 1;
            index = ClosingFence(lines, start, fence);
            if (opening.Groups["language"].Value != "csharp")
            {
                continue;
            }

            Assert.True(index < lines.Length, $"{document}:{start}: the C# fence is unclosed");
            var block = string.Join('\n', lines[start..index]);
            blocks.Add(new Block(start + 1, block));
        }

        return blocks;
    }

    private static int ClosingFence(string[] lines, int start, string fence)
    {
        for (var index = start; index < lines.Length; index++)
        {
            var line = lines[index].Trim();
            if (line.Length >= fence.Length && line.All(character =>
            {
                return character == fence[0];
            }))
            {
                return index;
            }
        }

        return lines.Length;
    }

    private static MetadataReference[] References(string readme)
    {
        var trusted = (string?)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")
            ?? throw new InvalidOperationException("The runtime reports no assembly paths.");
        var runtime = Path.GetDirectoryName(typeof(object).Assembly.Location);
        var aspNet = readme is Cookbook or GettingStarted
            ? Path.GetDirectoryName(typeof(Microsoft.AspNetCore.Builder.WebApplication).Assembly.Location)
            : null;
        MetadataReference[] references = trusted.Split(Path.PathSeparator)
            .Where(path =>
            {
                var directory = Path.GetDirectoryName(path);
                var name = Path.GetFileNameWithoutExtension(path);
                return directory == runtime || Libraries.Contains(name)
                    || (aspNet is not null && (directory == aspNet || name is "xunit.v3.assert" or "xunit.v3.core"));
            })
            .Select(path =>
            {
                return MetadataReference.CreateFromFile(path);
            }).ToArray();

        if (readme == "builder/README.md")
        {
            return references;
        }

        var hello = Directory.GetFiles(Path.Combine(AppContext.BaseDirectory, "ReadmeHello"), "*.cs", SearchOption.AllDirectories);
        var trees = hello.Select(path =>
        {
            return Parse(File.ReadAllText(path));
        }).Append(Parse(ConsumerTests.ImplicitUsings));
        var generated = CSharpCompilation.Create("Hello", trees, references,
            Application.WithOutputKind(OutputKind.DynamicallyLinkedLibrary));
        return [.. references, generated.ToMetadataReference()];
    }

    private static IEnumerable<string> Compile(string readme, Block block, MetadataReference[] references)
    {
        var header = readme == DotnetReadme
            ? """
              global using Bead;
              global using Bead.Transcoding.Http;
              global using Bead.Transport.Http;
              global using Bead.Transport.Mqtt;
              global using Bead.Transport.WebSockets;
              global using Hello.V1;
              global using System.Collections.Concurrent;
              global using System.Runtime.InteropServices;
              global using System.Text.Json;
              """
            : "";
        var prelude = readme == DotnetReadme ? ContextFor(block.Code) : "";
        var example = Parse($"{prelude}\n#line {block.Line} \"{readme}\"\n{block.Code}");
        var root = (CompilationUnitSyntax)example.GetRoot(TestContext.Current.CancellationToken);
        var options = root.Members.OfType<GlobalStatementSyntax>().Any()
            ? Application
            : Application.WithOutputKind(OutputKind.DynamicallyLinkedLibrary);

        var app = CSharpCompilation.Create("ReadmeExample",
            [Parse(ConsumerTests.ImplicitUsings), Parse(header), Parse(AppTypes(block.Code)), example],
            references, options);

        return Diagnostics(app, readme, block.Line);
    }

    private static string ContextFor(string code)
    {
        return code.Split('\n', 2)[0] switch
        {
            "await using var client = new WebSocketClient();" => """var port = 8411; const string Name = "Ada";""",
            "// the call that renews presents none: until a default is given again, a call that would" =>
                """await using var client = new WebSocketClient(); Task<string> SignIn(RequestOptions _) { return Task.FromResult(""); }""",
            "// one source for the upgrade's credential and the router's default, renewed together" =>
                """await using var client = new WebSocketClient(); var port = 8411; Task<string> SignIn() { return Task.FromResult(""); }""",
            "await using var server = new WebSocketServer<string>(new WebSocketServerOptions" => "var port = 8411;",
            "var stopping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);" or
                "server.Router.Error += (reason, connectionHandle) =>" or
                "server.Transport.Refusal += (refusal) =>" or "server.Router.AccessRefused += (refusal) =>" =>
                "await using var server = new WebSocketServer<string>();",
            "hello.On(HelloProcedures.SayHello, SayHello.Of(dependencies, hello.Outbound));" =>
                "HelloServer hello = default!; Dependencies dependencies = default!;",
            "await using var participant = new BrokerParticipant(new MqttBrokerAdapter(new MqttBrokerAdapterOptions" =>
                """const string password = "example";""",
            "await using var memory = new MemoryTransportServer();" =>
                "await using var webSocket = new WebSocketTransportServer();",
            _ => "",
        };
    }

    private static string AppTypes(string code)
    {
        const string account = """
            public sealed class Account
            {
                public bool Reaches(uint? destination) { return destination is not null; }
            }
            """;
        return code.StartsWith("// a requester reaches", StringComparison.Ordinal) ? account : "";
    }

    private static SyntaxTree Parse(string code)
    {
        return CSharpSyntaxTree.ParseText(code, Parsing, cancellationToken: TestContext.Current.CancellationToken);
    }

    private sealed record Block(int Line, string Code);
}

