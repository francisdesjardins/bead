using System.Diagnostics;
using System.Net.WebSockets;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Bead.Transport.WebSockets.Tests;

/// <summary><see cref="DebuggingPoint"/>: a debugging point an application starts, over a real WebSocket.</summary>
public sealed class DebuggingPointTests
{
    // constants

    private const string Host = "127.0.0.1";

    private const string Token = "a-token-that-only-this-test-knows";

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private static readonly JsonElement Nothing = JsonSerializer.SerializeToElement(new JsonObject());

    // helpers

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    // the port a server took
    private static async Task<int> StartOn(WebSocketServer<string> server)
    {
        return (await server.Transport.Start(new TransportServerStartOptions { Address = Host, FindOpenPort = true, CancellationToken = Cancelled })).Port;
    }

    private static async Task<Client<WebSocketTransportClient>> ConnectTo(int port, string? token = null)
    {
        var client = new Client<WebSocketTransportClient>(new WebSocketTransportClient(), new ClientOptions
        {
            AccessToken = token is null
                ? null
                : (_) =>
                {
                    return ValueTask.FromResult<string?>(token);
                },
        });

        await client.Transport.Connect(new WebSocketTransportClientConnectOptions { Host = Host, Port = port, CancellationToken = Cancelled });

        return client;
    }

    private static Task<JsonElement> Pull(Client<WebSocketTransportClient> tool)
    {
        return new ServiceClient<DebuggingProcedures>(DebuggingProcedures.All, tool).RequesterOf(DebuggingProcedures.Pull)(Nothing).WaitAsync(Patience, Cancelled);
    }

    private static async Task Eventually(Func<bool> holds)
    {
        var watch = Stopwatch.StartNew();

        while (!holds())
        {
            Assert.True(watch.Elapsed < Patience, "it came to hold in no time given");
            await Task.Delay(10, Cancelled);
        }
    }

    // what an upgrade that names an origin comes to
    private static async Task<string> UpgradeOf(int port, string origin)
    {
        using var socket = new ClientWebSocket();

        socket.Options.CollectHttpResponseDetails = true;
        socket.Options.SetRequestHeader("Origin", origin);

        try
        {
            await socket.ConnectAsync(new Uri($"ws://{Host}:{port}/"), Cancelled);

            return "open";
        }
        catch (WebSocketException)
        {
            return ((int)socket.HttpStatusCode).ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
    }

    // definition

    // debugging 14.11
    [Fact]
    public void A_point_is_refused_without_a_token_of_32_characters_or_with_one_off_its_grammar_whatever_its_address()
    {
        var whole = new string('x', 32);

        foreach (var token in new[] { "", new string('x', 31), $"{whole} ", $"{whole}é", new string('=', 32) })
        {
            var refused = Assert.Throws<ArgumentException>(() =>
            {
                return DebuggingPoint.Create(new DebugSources(), new DebuggingPointOptions { Token = token });
            });

            Assert.StartsWith("a debugging point's token is 32 characters at least, of an access token's grammar", refused.Message, StringComparison.Ordinal);
            Assert.True(token.Length == 0 || !refused.Message.Contains(token, StringComparison.Ordinal));
        }

        var options = new DebuggingPointOptions { Token = whole };
        Assert.NotNull(DebuggingPoint.Create(new DebugSources(), options));
        // options an application logs whole: a record prints its members
        Assert.DoesNotContain(whole, options.ToString(), StringComparison.Ordinal);
    }

    // debugging 14.1, 14.7, 14.9, 14.11 and 14.12
    [Fact]
    public async Task A_tool_that_holds_the_token_reads_the_calls_of_a_server_and_nothing_listens_before_it_does_nor_after_it_goes()
    {
        var registry = new MetricsRegistry();
        var sources = new DebugSources();
        await using var application = new WebSocketServer<string>(new WebSocketServerOptions { Server = new ServerOptions { MetricsRegistry = registry } });
        await using var point = DebuggingPoint.Create(sources, new DebuggingPointOptions { Token = Token });

        Greeter.Offer(application);
        sources.Register(ServerDebugSource.Of(application, new DebugSourceOptions
        {
            Name = "greeter",
            Exposition = () =>
            {
                return registry.Exposition().Text;
            },
        }));

        await using var caller = await ConnectTo(await StartOn(application));
        var port = await StartOn(point);
        var greet = Greeter.CallOf(caller);

        await greet("unseen").WaitAsync(Patience, Cancelled);
        Assert.False(application.Services.IsDebugging);

        await using var stranger = await ConnectTo(port, "a-token-that-was-guessed-by-a-tool");
        var refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return Pull(stranger);
        });

        Assert.True(refused.IsProtocol(ProtocolCode.SessionRequired));
        Assert.False(application.Services.IsDebugging);

        var tool = await ConnectTo(port, Token);

        await Pull(tool);
        Assert.True(application.Services.IsDebugging);
        await greet("a secret").WaitAsync(Patience, Cancelled);

        var records = new List<JsonElement>();

        while (records.Count < 4)
        {
            records.AddRange((await Pull(tool)).GetProperty("records").EnumerateArray());
        }

        Assert.Equal(["envelope rx", "call rx", "envelope tx", "call tx"], records.Select((record) =>
        {
            return $"{record.GetProperty("kind").GetString()} {record.GetProperty("direction").GetString()}";
        }));
        Assert.DoesNotContain("a secret", string.Concat(records.Select((record) =>
        {
            return record.GetRawText();
        })), StringComparison.Ordinal);

        var exposition = await new ServiceClient<DebuggingProcedures>(DebuggingProcedures.All, tool)
            .RequesterOf(DebuggingProcedures.Exposition)(JsonElement.Parse("""{"source":1}"""))
            .WaitAsync(Patience, Cancelled);

        Assert.Contains("# TYPE bead_server_call_started_total counter", exposition.GetProperty("text").GetString(), StringComparison.Ordinal);

        await tool.DisposeAsync();
        await Eventually(() =>
        {
            return !application.Services.IsDebugging;
        });
    }

    // debugging 14.11
    [Fact]
    public async Task A_point_takes_the_extension_s_origin_and_those_it_is_given_and_refuses_a_page_of_any_other()
    {
        await using var point = DebuggingPoint.Create(new DebugSources(), new DebuggingPointOptions { Origins = ["http://tool.test"], Token = Token });
        var port = await StartOn(point);

        Assert.Equal(
            ["open", "open", "403"],
            [await UpgradeOf(port, DebuggingPoint.DevToolsExtensionOrigin), await UpgradeOf(port, "http://tool.test"), await UpgradeOf(port, "http://any.test")]);
    }
}
