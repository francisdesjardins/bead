using System.Text.Json;
using System.Text.Json.Nodes;

namespace Bead.Transport.WebSockets.Tests;

/// <summary><see cref="DebuggingService"/>, on a server in memory, which any transport of Bead's would be.</summary>
public sealed class DebuggingServiceTests
{
    // constants

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    private static readonly JsonElement Nothing = JsonSerializer.SerializeToElement(new JsonObject());

    // helpers

    private sealed class Tool(Client<MemoryTransportClient> client) : IAsyncDisposable
    {
        private readonly ServiceClient<DebuggingProcedures> _service = new(DebuggingProcedures.All, client);

        public Task<JsonElement> Pull()
        {
            return _service.RequesterOf(DebuggingProcedures.Pull)(Nothing).WaitAsync(Patience, Cancelled);
        }

        public Task<JsonElement> Exposition(JsonElement asked)
        {
            return _service.RequesterOf(DebuggingProcedures.Exposition)(asked).WaitAsync(Patience, Cancelled);
        }

        public ValueTask DisposeAsync()
        {
            return client.DisposeAsync();
        }
    }

    private sealed class Started : IAsyncDisposable
    {
        private readonly MemoryTransportServer _transport = new();
        private readonly Server<string> _server;

        public Started()
        {
            _server = new Server<string>(_transport, new ServerOptions
            {
                Credentials = new Credentials
                {
                    Audiences = ["test"],
                    VerifyAccessToken = (_, _) =>
                    {
                        return ValueTask.FromResult<JsonElement?>(JsonSerializer.SerializeToElement(new
                        {
                            aud = "test",
                            exp = _transport.Clock.GetUtcNow().ToUnixTimeSeconds() + 60,
                            iss = "test",
                            sub = "test",
                        }));
                    },
                },
            });

            new DebuggingService(Sources, _transport.Clock).Server.Offer(_server);
        }

        public DebugSources Sources { get; } = new();

        public Task<TransportServerAddress> Start()
        {
            return _transport.Start();
        }

        public async Task<Tool> Connect(string? token)
        {
            var client = new Client<MemoryTransportClient>(new MemoryTransportClient(), new ClientOptions
            {
                AccessToken = token is null
                    ? null
                    : (_) =>
                    {
                        return ValueTask.FromResult<string?>(token);
                    },
            });

            await client.Transport.Connect(new MemoryTransportClientConnectOptions { Server = _transport, CancellationToken = Cancelled });

            return new Tool(client);
        }

        public ValueTask DisposeAsync()
        {
            return _server.DisposeAsync();
        }
    }

    private static CancellationToken Cancelled
    {
        get
        {
            return TestContext.Current.CancellationToken;
        }
    }

    private static async Task<Started> StartService()
    {
        var started = new Started();

        await started.Start();

        return started;
    }

    // definition

    // debugging 14.7 and 14.7.1
    [Fact]
    public async Task The_service_answers_a_session_alone_with_the_sources_of_its_point()
    {
        await using var started = await StartService();
        await using var tool = await started.Connect("a-token-of-the-test");
        await using var stranger = await started.Connect(null);

        started.Sources.Register(new HandSource { Name = "a source" }.Source());

        var refused = await Assert.ThrowsAsync<FailureException>(stranger.Pull);

        Assert.True(refused.IsProtocol(ProtocolCode.SessionRequired));

        refused = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return stranger.Exposition(JsonElement.Parse("""{"source":1}"""));
        });

        Assert.True(refused.IsProtocol(ProtocolCode.SessionRequired));
        Assert.Equal(
            """{"dropped":0,"protocol":1,"records":[],"sources":[{"id":1,"name":"a source","side":"server"}],"watch":1}""",
            (await tool.Pull()).GetRawText());
    }

    // debugging 14.8 and 14.7.2
    [Fact]
    public async Task An_exposition_is_the_source_s_text_and_null_for_one_that_has_none_that_throws_or_that_is_not_there()
    {
        await using var started = await StartService();
        await using var tool = await started.Connect("a-token-of-the-test");

        started.Sources.Register(new HandSource
        {
            Gives = () =>
            {
                return "its families";
            },
        }.Source());
        started.Sources.Register(new HandSource().Source());
        started.Sources.Register(new HandSource
        {
            Gives = () =>
            {
                throw new InvalidOperationException("unreadable");
            },
        }.Source());

        var texts = new List<string>();

        foreach (var asked in new[] { """{"source":1}""", """{"source":2}""", """{"source":3}""", """{"source":4}""", "null" })
        {
            texts.Add((await tool.Exposition(JsonElement.Parse(asked))).GetRawText());
        }

        Assert.Equal(["""{"text":"its families"}""", """{"text":null}""", """{"text":null}""", """{"text":null}""", """{"text":null}"""], texts);
    }

    // debugging 14.10
    [Fact]
    public async Task A_fifth_watch_is_answered_TOO_MANY_WATCHES_its_failure_1()
    {
        await using var started = await StartService();
        var tools = new List<Tool>();

        for (var index = 0; index < 5; index += 1)
        {
            tools.Add(await started.Connect("a-token-of-the-test"));
        }

        foreach (var tool in tools.Take(4))
        {
            await tool.Pull();
        }

        var refused = await Assert.ThrowsAsync<FailureException>(tools[4].Pull);

        Assert.True(DebuggingProcedures.Failures.Is(refused, DebuggingFailure.TooManyWatches));
        Assert.Equal(1, DebuggingFailure.TooManyWatches.Code);

        foreach (var tool in tools)
        {
            await tool.DisposeAsync();
        }
    }
}
