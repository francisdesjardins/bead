using System.Globalization;
using System.Text.Json;
using Bead.Tests;
using Bead.Transcoding.Http;
using Bead.Transport.WebSockets;

namespace Bead.Transport.Http.Tests;

/// <summary>
/// <c>spec/limits.json</c>'s facade cases, played against the C# side: each server and client that
/// takes its router's limits beside its transport's options, and the HTTP gateway, built with what a
/// case gives and nothing listening. The router's own cases are <c>RouterLimitsTests</c>'.
/// </summary>
public sealed class LimitsTests
{
    // constants

    // the builders this file plays
    private static readonly HashSet<string> Facades = new(StringComparer.Ordinal) { "httpClient", "httpGateway", "httpServer", "webSocketClient", "webSocketServer" };

    // helpers

    // the facade or the gateway `entry` builds: its limits, its message bound and the option beside
    // them as the case gives them, a JWT taken or presented when it says so
    private static async Task<Built> BuiltOf(JsonElement entry)
    {
        var limits = LimitCases.LimitsOf(entry);
        var takesJwt = LimitCases.TakesJwt(entry);
        var credentials = takesJwt ? LimitCases.JwtCredentials : null;
        Credential? credential = takesJwt ? LimitCases.Jwt : null;
        int? messageBytes = entry.TryGetProperty("messageBytes", out var given) ? given.GetInt32() : null;
        var beside = entry.TryGetProperty("beside", out var option) ? option.EnumerateObject().Single() : (JsonProperty?)null;

        int Count()
        {
            return beside!.Value.Value.GetInt32();
        }

        TimeSpan Time()
        {
            return TimeSpan.FromMilliseconds(beside!.Value.Value.GetInt64());
        }

        switch (entry.GetProperty("builder").GetString())
        {
            case "httpServer":
                {
                    var transport = new HttpTransportServerOptions();
                    var server = new HttpServer<string>(new HttpServerOptions
                    {
                        Server = new ServerOptions { Credentials = credentials, Limits = limits },
                        Transport = beside?.Name == "maximumWaitingExchanges" ? transport with { MaximumWaitingExchanges = Count() } : transport,
                    });

                    return new Built([server], server.Transport.Gauges().Ceilings);
                }

            case "httpClient":
                {
                    var transport = new HttpTransportClientOptions();
                    var client = new BeadHttpClient(new BeadHttpClientOptions
                    {
                        Credential = credential,
                        Limits = limits,
                        Transport = beside?.Name == "exchangeTimeout" ? transport with { ExchangeTimeout = Time() } : transport,
                    });

                    return new Built([client], null);
                }

            case "webSocketServer":
                {
                    var transport = new WebSocketTransportServerOptions { MaximumMessageBytes = messageBytes };
                    var server = new WebSocketServer<string>(new WebSocketServerOptions
                    {
                        Server = new ServerOptions { Credentials = credentials, Limits = limits },
                        Transport = beside?.Name == "maximumConnections" ? transport with { MaximumConnections = Count() } : transport,
                    });

                    return new Built([server], server.Transport.Gauges().Ceilings);
                }

            case "webSocketClient":
                {
                    var transport = new WebSocketTransportClientOptions { MaximumMessageBytes = messageBytes };
                    var client = new WebSocketClient(new WebSocketClientOptions
                    {
                        Credential = credential,
                        Limits = limits,
                        Transport = beside?.Name == "heartbeat" ? transport with { Heartbeat = Time() } : transport,
                    });

                    return new Built([client], null);
                }

            case "httpGateway":
                {
                    var memory = new MemoryTransportServer();

                    try
                    {
                        var options = new HttpGatewayOptions
                        {
                            Authorization = takesJwt ? GatewayAuthorization.BearerJwt : GatewayAuthorization.Elsewhere,
                            Limits = limits,
                            Routes = [],
                            Transport = memory,
                        };
                        var gateway = new HttpGateway(beside?.Name == "maximumExchanges" ? options with { MaximumExchanges = Count() } : options);

                        return new Built([gateway, memory], null);
                    }
                    catch
                    {
                        await memory.DisposeAsync();

                        throw;
                    }
                }

            default:
                throw new InvalidOperationException($"{entry.GetProperty("name").GetString()}: {entry.GetProperty("builder").GetString()} is no facade");
        }
    }

    // definition

    // spec 12.2, 15.3, 15.11, 15.12; transcoding 10.2
    [Fact]
    public async Task Plays_every_facade_case_of_the_limits_but_those_a_row_of_the_support_matrix_excuses_this_side_from()
    {
        using var file = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(AppContext.BaseDirectory, "limits.json"), TestContext.Current.CancellationToken));
        var facades = file.RootElement.GetProperty("cases").EnumerateArray().Where((entry) =>
        {
            return Facades.Contains(entry.GetProperty("builder").GetString()!);
        }).ToList();
        var culture = CultureInfo.CurrentCulture;
        var played = 0;

        try
        {
            // * every number a refusal names written alike in every culture
            CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("sv-SE");

            foreach (var entry in facades)
            {
                if (LimitCases.IsExcused(entry))
                {
                    continue;
                }

                played += 1;

                if (entry.GetProperty("outcome").GetString() == "taken")
                {
                    await using var built = await BuiltOf(entry);
                    var name = entry.GetProperty("name").GetString();

                    if (entry.TryGetProperty("ceilings", out var ceilings))
                    {
                        foreach (var ceiling in ceilings.EnumerateObject())
                        {
                            Assert.Equal((name, ceiling.Name, ceiling.Value.GetInt64()), (name, ceiling.Name, built.Ceilings![ceiling.Name]));
                        }
                    }
                }
                else
                {
                    Exception? reason = null;

                    try
                    {
                        await using var built = await BuiltOf(entry);
                    }
                    catch (Exception refused)
                    {
                        reason = refused;
                    }

                    LimitCases.AssertRefused(file.RootElement, (entry, reason));
                }
            }
        }
        finally
        {
            CultureInfo.CurrentCulture = culture;
        }

        // every builder played, none left out by a name the file does not use
        Assert.Equal(Facades.Order(StringComparer.Ordinal), facades.Select((entry) =>
        {
            return entry.GetProperty("builder").GetString()!;
        }).Distinct().Order(StringComparer.Ordinal));
        Assert.True(played > 0);
    }

    // a facade or the gateway once built: what it takes apart, in order, and its transport's
    // ceilings, read unstarted, where it has one
    private sealed record Built(IReadOnlyList<IAsyncDisposable> Parts, IReadOnlyDictionary<string, long>? Ceilings) : IAsyncDisposable
    {
        public async ValueTask DisposeAsync()
        {
            foreach (var part in Parts)
            {
                await part.DisposeAsync();
            }
        }
    }
}
