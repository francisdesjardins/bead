using System.Globalization;
using System.Net;
using System.Net.Sockets;
using Bead.Stations.V1;
using Bead.Transcoding.Http;
using Bead.Transport.Amqp;
using Bead.Transport.Http;
using Bead.Transport.Mqtt;
using Bead.Transport.WebSockets;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

namespace Bead.Goldens.Tests;

/// <summary>
/// The goldens' wired output, <c>wiring/</c>, compiled with a consumer's use of it (decision 0058):
/// its records and its options are sealed classes of <c>required</c> members, so a record of
/// resolvers missing one, and options missing a transport, do not compile (CS9035). The twin of the
/// TypeScript target's type-check of <c>use-wiring.ts</c>, in <c>typescript.test.ts</c>, and of the
/// Rust side's E0063, in <c>bead-goldens</c>. Then run, as Bead.Goldens compiles it: a stop after a
/// failed start, and a shaping function that sets the wiring's own members, the twins of
/// <c>bead-goldens</c>' <c>wiring.rs</c> and of the TypeScript target's <c>wiring.test.ts</c>.
/// </summary>
public sealed class WiringTests
{
    // types

    // the ports a run draws: each listener's, and one nothing listens on, which each client and
    // each broker's adapter is pointed at
    private sealed record Ports
    {
        public required int WebSocket { get; init; }

        public required int Http { get; init; }

        public required int Gateway { get; init; }

        public required int Nothing { get; init; }
    }

    // the shaping functions a run hands its broker kinds' transports and its gateway, none by default
    private sealed record Shapes
    {
        public Func<BrokerTransportServerOptions, BrokerTransportServerOptions>? Broker { get; init; }

        public Func<HttpGatewayOptions, HttpGatewayOptions>? Gateway { get; init; }
    }

    // constants

    // the loopback every listener and every client of a run is on
    private const string Loopback = "127.0.0.1";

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

            public static BeadWiringTransports Transports(BeadWiringServerTransports server, BeadWiringClientTransports client, BeadWiringBrokers brokers, BeadWiringGateway gateway)
            {
                return new BeadWiringTransports { Server = server, Client = client, Brokers = brokers, Gateway = gateway };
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

    // a port nothing listens on once it settles: drawn by binding port 0, then let go
    private static int PortOf()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);

        listener.Start();

        try
        {
            return ((IPEndPoint)listener.LocalEndpoint).Port;
        }
        finally
        {
            listener.Stop();
        }
    }

    // whether `port` binds on the loopback now
    private static bool Binds(int port)
    {
        var listener = new TcpListener(IPAddress.Loopback, port);

        try
        {
            listener.Start();
            listener.Stop();

            return true;
        }
        catch (SocketException)
        {
            return false;
        }
    }

    // a broker adapter's link, to a broker that is not there
    private static Uri BrokerOf(string scheme, Ports ports)
    {
        return new Uri($"{scheme}://{Loopback}:{ports.Nothing}");
    }

    // the golden's wiring options: every listener on the loopback at its port, each client and each
    // broker's adapter at one nothing listens on, and the shaping functions `shapes` gives
    private static BeadWiringOptions<object> OptionsOf(Ports ports, Shapes shapes)
    {
        return new BeadWiringOptions<object>
        {
            Services = new BeadWiringServices<object>
            {
                Station = new BeadWiringStationService<object>
                {
                    Server = new ServiceServerOptions<StationProcedures>
                    {
                        Admissions = new StationAdmissions
                        {
                            Operator = new AdmissionHook
                            {
                                Admits = (request) =>
                                {
                                    return false;
                                },
                                Detail = "the hook operator is not written yet",
                            },
                        },
                    },
                    Resolvers = (station) =>
                    {
                        return new StationResolvers
                        {
                            Report = (request, response) =>
                            {
                                return response.Answer(request.Payload);
                            },
                            Watch = (request, response) =>
                            {
                                return response.Answer(request.Payload);
                            },
                        };
                    },
                    Commands = (station) =>
                    {
                        return new StationCommandResolvers
                        {
                            AskName = (request, response) =>
                            {
                                return response.Answer("station");
                            },
                        };
                    },
                },
            },
            Transports = new BeadWiringTransports
            {
                Server = new BeadWiringServerTransports
                {
                    WebSocket = new BeadWiringWebSocketServer
                    {
                        Transport = new WebSocketTransportServerOptions(),
                        Start = new TransportServerStartOptions { Address = Loopback, Port = ports.WebSocket },
                    },
                    Http = new BeadWiringHttpServer
                    {
                        Transport = new HttpTransportServerOptions(),
                        Start = new TransportServerStartOptions { Address = Loopback, Port = ports.Http },
                    },
                    Mqtt = new BeadWiringBrokerName { Name = "station" },
                    MqttReport = new BeadWiringBrokerName { Name = "station_report" },
                    Amqp = new BeadWiringBrokerName { Name = "station" },
                },
                Client = new BeadWiringClientTransports
                {
                    WebSocket = new BeadWiringWebSocketClient
                    {
                        Connect = new WebSocketTransportClientConnectOptions { Host = Loopback, Port = ports.Nothing },
                    },
                    Http = new BeadWiringHttpClient
                    {
                        Connect = new HttpTransportClientConnectOptions { Host = Loopback, Port = ports.Nothing },
                    },
                    Mqtt = new BeadWiringBrokerClient { Connect = new BrokerTransportClientConnectOptions { Server = "station" } },
                    MqttReport = new BeadWiringBrokerClient { Connect = new BrokerTransportClientConnectOptions { Server = "station_report" } },
                    Amqp = new BeadWiringBrokerClient { Connect = new BrokerTransportClientConnectOptions { Server = "station" } },
                },
                Brokers = new BeadWiringBrokers
                {
                    Mqtt = new BeadWiringMqtt
                    {
                        Server = new BeadWiringMqttServer
                        {
                            Adapter = new MqttBrokerAdapterOptions { Uri = BrokerOf("mqtt", ports), Id = "station-server", Password = "station" },
                            Transport = shapes.Broker,
                        },
                        Client = new BeadWiringMqttClient
                        {
                            Adapter = new MqttBrokerAdapterOptions { Uri = BrokerOf("mqtt", ports), Id = "station-client", Password = "station" },
                        },
                    },
                    Amqp = new BeadWiringAmqp
                    {
                        Server = new BeadWiringAmqpServer
                        {
                            Adapter = new AmqpBrokerAdapterOptions { Uri = BrokerOf("amqp", ports), Id = "station-server", Password = "station" },
                            Transport = shapes.Broker,
                        },
                        Client = new BeadWiringAmqpClient
                        {
                            Adapter = new AmqpBrokerAdapterOptions { Uri = BrokerOf("amqp", ports), Id = "station-client", Password = "station" },
                        },
                    },
                },
                Gateway = new BeadWiringGateway
                {
                    Gateway = shapes.Gateway,
                    Start = new HttpGatewayStartOptions { Address = Loopback, Port = ports.Gateway },
                },
            },
        };
    }

    // definition

    [Fact]
    public async Task A_wiring_gives_its_server_the_supplied_options()
    {
        var ports = new Ports { WebSocket = PortOf(), Http = PortOf(), Gateway = PortOf(), Nothing = PortOf() };
        var options = OptionsOf(ports, new Shapes());
        await using var wiring = new BeadWiring<object>(new BeadWiringOptions<object>
        {
            Services = options.Services,
            Transports = options.Transports,
            ServerOptions = new ServerOptions
            {
                Limits = new RouterLimits { MaximumAnsweringCalls = 7 },
            },
        });

        Assert.Equal(7, wiring.Server.Router.Limits.MaximumAnsweringCalls);

        await using var defaults = new BeadWiring<object>(options);

        Assert.Equal(RouterLimits.Default.MaximumAnsweringCalls, defaults.Server.Router.Limits.MaximumAnsweringCalls);
    }

    [Fact]
    public async Task A_stop_after_a_failed_start_settles_and_frees_each_port_the_start_bound()
    {
        var ports = new Ports { WebSocket = PortOf(), Http = PortOf(), Gateway = PortOf(), Nothing = PortOf() };
        var wiring = new BeadWiring<object>(OptionsOf(ports, new Shapes()));

        // * its first broker kind's transport fails its start, after the WebSocket and HTTP
        // transports listen
        await Assert.ThrowsAnyAsync<Exception>(() =>
        {
            return wiring.Start();
        });
        Assert.False(Binds(ports.WebSocket));
        Assert.False(Binds(ports.Http));

        // * the stop asks every part and settles, and each port binds again at once
        await wiring.Stop();

        Assert.True(Binds(ports.WebSocket));
        Assert.True(Binds(ports.Http));
        Assert.True(Binds(ports.Gateway));
    }

    [Fact]
    public async Task A_shaping_function_that_sets_the_wirings_own_members_is_overridden()
    {
        var ports = new Ports { WebSocket = PortOf(), Http = PortOf(), Gateway = PortOf(), Nothing = PortOf() };
        var shapes = new Shapes
        {
            Broker = (options) =>
            {
                return options with { Names = [], ProceduresByName = null };
            },
            Gateway = (options) =>
            {
                return options with { Routes = [] };
            },
        };

        // * what the shaping functions set, the wiring sets again: its broker kinds' names among them
        await using var wiring = new BeadWiring<object>(OptionsOf(ports, shapes));

        // * what the shaping function would have given, the runtime refuses: a transport with no name
        await using var participant = new BrokerParticipant(new MqttBrokerAdapter(new MqttBrokerAdapterOptions { Uri = BrokerOf("mqtt", ports), Id = "other", Password = "other" }));

        Assert.Throws<ArgumentException>(() =>
        {
            participant.Server(shapes.Broker(new BrokerTransportServerOptions { Names = ["station"] }));
        });
    }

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
            .Replace("Server = server, Client = client,", "Server = server,", StringComparison.Ordinal));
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
