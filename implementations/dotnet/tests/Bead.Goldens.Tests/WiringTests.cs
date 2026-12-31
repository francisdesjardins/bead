using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text.Json;
using System.Threading.Channels;
using Bead.Stations.V1;
using Bead.Transcoding.Http;
using Bead.Transport.Amqp;
using Bead.Transport.Http;
using Bead.Transport.Mqtt;
using Bead.Transport.WebSockets;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Keyword = Bead.KeywordWiring.V1;

namespace Bead.Goldens.Tests;

/// <summary>
/// The goldens' wired output, <c>wiring/</c>, compiled with a consumer's use of it (decision 0058):
/// its records and its options are sealed classes of <c>required</c> members, so a record of
/// resolvers missing one, and options missing a transport, do not compile (CS9035). The twin of the
/// TypeScript target's type-check of <c>use-wiring.ts</c>, in <c>typescript.test.ts</c>, and of the
/// Rust side's E0063, in <c>bead-goldens</c>. Then run, as Bead.Goldens compiles it: a stop after a
/// failed start, and a shaping function that sets the wiring's own members, the twins of
/// <c>bead-goldens</c>' <c>wiring.rs</c> and of the TypeScript target's <c>wiring.test.ts</c>. And the
/// keyword output's wiring, <c>keyword-wiring/</c>, run over one WebSocket transport with the
/// server's options given or left out: its verifier and its registry, then its limits raised beside
/// the transports' bounds; what each service offers, asked once its server is made; and what its
/// report hears, once a report, and what it throws.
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

    // a run of the keyword output's wiring: the port its server transport listens on and its
    // client connects to, and what the run gives beside it
    private sealed record KeywordRun
    {
        public required int Port { get; init; }

        public ServerOptions? Server { get; init; }

        public WebSocketTransportServerOptions Transport { get; init; } = new();

        public WebSocketClientOptions? Client { get; init; }

        public string? Credential { get; init; }

        // what the service Async offers, one that answers its request's length by default
        public Func<IBeadServer<object>, Keyword.BeadWiringAsyncOffer>? Async { get; init; }

        // the client's answer to To's command, its request's text by default
        public ServiceResolverCallback<string, string, NoFailure>? Notify { get; init; }

        // what hears each part's reports, nothing by default
        public Action<PartReport>? Report { get; init; }
    }

    // what the resolver that signs its caller in is given
    private sealed class SignInDependencies(SessionManager<object> sessions)
    {
        public SessionManager<object> Sessions { get; } = sessions;
    }

    // constants

    // the loopback every listener and every client of a run is on
    private const string Loopback = "127.0.0.1";

    // what the keyword output's client carries on its upgrade, which a run's verifier accepts
    private const string Carried = "Bearer wired";

    // a page the server lists no origin for, and what a side's resolver throws
    private const string Page = "https://page.example";
    private const string TwoLines = "one line\nand another";

    // 32 MiB and 64 MiB: the bounds a run raises past the defaults
    private const int RaisedBytes = 33_554_432;
    private const int RaisedWindowBytes = 67_108_864;

    // 24 MiB: the payload a run raises to, under its envelope
    private const int RaisedPayloadBytes = 25_165_824;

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
                    Server = (_) =>
                    {
                        return new BeadWiringStationOffer
                        {
                            Options = new ServiceServerOptions<StationProcedures>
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

    // the keyword output's report, answering the length of its request's JSON, under its service's
    // failures
    private static ServiceResolverCallback<JsonElement, JsonElement, TFailure> ReportOf<TFailure>()
        where TFailure : IApplicationFailure
    {
        return (request, response) =>
        {
            var length = JsonSerializer.SerializeToUtf8Bytes(request.Payload).Length;

            return response.Answer(JsonSerializer.SerializeToElement(new Dictionary<string, int> { ["length"] = length }));
        };
    }

    // a report that signs its caller in under the name it gives, by the sessions it depends on
    private static ServiceResolverCallback<JsonElement, JsonElement, Keyword.AsyncFailures.Report> SignIn(SignInDependencies dependencies, Keyword.AsyncOutbound sends)
    {
        _ = sends;

        return (request, response) =>
        {
            var session = dependencies.Sessions.Set(dependencies.Sessions.Create(request.ConnectionHandle) with { Data = request.Payload.GetString() });

            return response.Answer(JsonSerializer.SerializeToElement(new Dictionary<string, object?> { ["as"] = session.Data }));
        };
    }

    // what a service of the keyword output that no test calls answers: the request itself
    private static Task AnswerNotifying(RequestProps<JsonElement> request, IServiceNotificationResponse<JsonElement, NoFailure> response)
    {
        return response.Answer(request.Payload);
    }

    private static Task AnswerCommand(RequestProps<string> request, IServiceResponse<string, NoFailure> response)
    {
        return response.Answer(request.Payload);
    }

    // Async, whose report throws over two lines
    private static Keyword.BeadWiringAsyncOffer Throwing(IBeadServer<object> server)
    {
        _ = server;

        return new Keyword.BeadWiringAsyncOffer
        {
            Options = new ServiceServerOptions<Keyword.AsyncProcedures>(),
            Resolvers = (_) =>
            {
                return new Keyword.AsyncResolvers
                {
                    Report = (_, _) =>
                    {
                        throw new InvalidOperationException(TwoLines);
                    },
                };
            },
        };
    }

    // the status an upgrade is refused with: a page's, whose origin the server does not list
    private static async Task<HttpStatusCode> RefusalOf(int port)
    {
        using var page = new ClientWebSocket();

        page.Options.CollectHttpResponseDetails = true;
        page.Options.SetRequestHeader("Origin", Page);

        await Assert.ThrowsAsync<WebSocketException>(() =>
        {
            return page.ConnectAsync(new Uri($"ws://{Loopback}:{port}"), TestContext.Current.CancellationToken);
        });

        return page.HttpStatusCode;
    }

    // a call of Async's report that its server fails
    private static async Task Fails(Keyword.BeadWiring<object> wiring)
    {
        var failed = await Assert.ThrowsAsync<FailureException>(() =>
        {
            return wiring.Clients.WebSocket.Async.Report(JsonSerializer.SerializeToElement("ada"), new RequestOptions { CancellationToken = TestContext.Current.CancellationToken });
        });

        Assert.Equal((ushort)ProtocolCode.ProcedureFailed, failed.Code);
    }

    // the reports a wiring tells, each read as it comes
    private static async Task<PartReport> Next(ChannelReader<PartReport> told)
    {
        return await told.ReadAsync(TestContext.Current.CancellationToken).AsTask().WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);
    }

    // the keyword output's wiring options: each service's report answering its request's length,
    // its server transport on the loopback at its port, and its client connecting there
    private static Keyword.BeadWiringOptions<object> KeywordOptionsOf(KeywordRun run)
    {
        return new Keyword.BeadWiringOptions<object>
        {
            Server = run.Server,
            Report = run.Report,
            Services = new Keyword.BeadWiringServices<object>
            {
                Class = new Keyword.BeadWiringClassService<object>
                {
                    Server = (_) =>
                    {
                        return new Keyword.BeadWiringClassOffer
                        {
                            Options = new ServiceServerOptions<Keyword.ClassProcedures>(),
                            Resolvers = (_) =>
                            {
                                return new Keyword.ClassResolvers { Report = ReportOf<Keyword.ClassFailures.Report>() };
                            },
                        };
                    },
                },
                Client = new Keyword.BeadWiringClientService<object>
                {
                    Server = (_) =>
                    {
                        return new Keyword.BeadWiringClientOffer
                        {
                            Options = new ServiceServerOptions<Keyword.ClientProcedures>(),
                            Resolvers = (_) =>
                            {
                                return new Keyword.ClientResolvers { Report = ReportOf<Keyword.ClientFailures.Report>() };
                            },
                        };
                    },
                },
                Options = new Keyword.BeadWiringOptionsService<object>
                {
                    Server = (_) =>
                    {
                        return new Keyword.BeadWiringOptionsOffer
                        {
                            Options = new ServiceServerOptions<Keyword.OptionsProcedures>(),
                            Resolvers = (_) =>
                            {
                                return new Keyword.OptionsResolvers { Report = ReportOf<Keyword.OptionsFailures.Report>() };
                            },
                        };
                    },
                },
                Async = new Keyword.BeadWiringAsyncService<object>
                {
                    Server = run.Async ?? ((_) =>
                    {
                        return new Keyword.BeadWiringAsyncOffer
                        {
                            Options = new ServiceServerOptions<Keyword.AsyncProcedures>(),
                            Resolvers = (_) =>
                            {
                                return new Keyword.AsyncResolvers { Report = ReportOf<Keyword.AsyncFailures.Report>() };
                            },
                        };
                    }),
                },
                Object = new Keyword.BeadWiringObjectService<object>
                {
                    Server = (_) =>
                    {
                        return new Keyword.BeadWiringObjectOffer
                        {
                            Options = new ServiceServerOptions<Keyword.ObjectProcedures>(),
                            Resolvers = (_) =>
                            {
                                return new Keyword.ObjectResolvers { Report = ReportOf<Keyword.ObjectFailures.Report>() };
                            },
                        };
                    },
                },
                Server = new Keyword.BeadWiringServerService<object>
                {
                    Server = (_) =>
                    {
                        return new Keyword.BeadWiringServerOffer
                        {
                            Options = new ServiceServerOptions<Keyword.ServerProcedures>(),
                            Resolvers = (_) =>
                            {
                                return new Keyword.ServerResolvers { Report = ReportOf<Keyword.ServerFailures.Report>() };
                            },
                        };
                    },
                },
                To = new Keyword.BeadWiringToService<object>
                {
                    Server = (_) =>
                    {
                        return new Keyword.BeadWiringToOffer
                        {
                            Options = new ServiceServerOptions<Keyword.ToProcedures>(),
                            Resolvers = (_) =>
                            {
                                return new Keyword.ToResolvers { To = AnswerNotifying };
                            },
                        };
                    },
                    Commands = (_) =>
                    {
                        return new Keyword.ToCommandResolvers { Notify = run.Notify ?? AnswerCommand };
                    },
                },
                Mqtt = new Keyword.BeadWiringMqttService<object>
                {
                    Server = (_) =>
                    {
                        return new Keyword.BeadWiringMqttOffer
                        {
                            Options = new ServiceServerOptions<Keyword.MqttProcedures>(),
                            Resolvers = (_) =>
                            {
                                return new Keyword.MqttResolvers
                                {
                                    Command = AnswerNotifying,
                                    Notify = AnswerNotifying,
                                    Offer = ReportOf<Keyword.MqttFailures.Offer>(),
                                    To = AnswerNotifying,
                                };
                            },
                        };
                    },
                    Commands = (_) =>
                    {
                        return new Keyword.MqttCommandResolvers { Outbound = AnswerCommand, ToEach = AnswerCommand, ToOthers = AnswerCommand };
                    },
                },
            },
            Transports = new Keyword.BeadWiringTransports
            {
                Server = new Keyword.BeadWiringServerTransports
                {
                    WebSocket = new Keyword.BeadWiringWebSocketServer
                    {
                        Transport = run.Transport,
                        Start = new TransportServerStartOptions { Address = Loopback, Port = run.Port },
                    },
                },
                Client = new Keyword.BeadWiringClientTransports
                {
                    WebSocket = new Keyword.BeadWiringWebSocketClient
                    {
                        Client = run.Client,
                        Connect = new WebSocketTransportClientConnectOptions { Host = Loopback, Port = run.Port, Credential = run.Credential },
                    },
                },
            },
        };
    }

    // definition

    [Fact]
    public async Task A_wired_server_given_a_verifier_answers_an_ELSEWHERE_call_and_counts_it_in_its_registry()
    {
        var at = JsonSerializer.SerializeToElement(new Dictionary<string, int> { ["at"] = 1 });
        var elsewhere = new RequestOptions { Credential = Credential.Elsewhere(Carried), CancellationToken = TestContext.Current.CancellationToken };

        // * no server options: its router takes no ELSEWHERE, though the upgrade carried a credential
        await using (var bare = new Keyword.BeadWiring<object>(KeywordOptionsOf(new KeywordRun { Port = PortOf(), Credential = Carried })))
        {
            await bare.Start();

            var refused = await Assert.ThrowsAsync<FailureException>(() =>
            {
                return bare.Clients.WebSocket.Async.Report(at, elsewhere);
            });

            Assert.Equal((ushort)ProtocolCode.CredentialUnsupported, refused.Code);
        }

        // * a verifier that accepts what the upgrade carried, and a registry: the same call answered,
        // and counted
        var registry = new MetricsRegistry();
        var verified = new List<string>();
        var server = new ServerOptions
        {
            Credentials = new Credentials
            {
                Verify = (request, _) =>
                {
                    var carried = request.Carried;
                    verified.Add(carried);

                    return ValueTask.FromResult<ElsewhereSession?>(carried == Carried ? new ElsewhereSession { Id = "wired" } : null);
                },
            },
            MetricsRegistry = registry,
        };

        await using var wiring = new Keyword.BeadWiring<object>(KeywordOptionsOf(new KeywordRun { Port = PortOf(), Server = server, Credential = Carried }));

        await wiring.Start();

        Assert.Equal(8, (await wiring.Clients.WebSocket.Async.Report(at, elsewhere)).GetProperty("length").GetInt32());
        Assert.Equal([Carried], verified);
        Assert.Contains("bead_server_call_started_total{rpc_method=\"4/report\"} 1", registry.Exposition().Text.Split('\n'));
    }

    [Fact]
    public async Task A_wired_server_and_its_WebSocket_transport_both_raised_carry_an_envelope_past_the_default_bound()
    {
        // * the router's limits on both sides, the budget at its default, and the server transport's
        // message bound; the client's derives from its limits
        var limits = new RouterLimits
        {
            MaximumEnvelopeBytes = RaisedBytes,
            ChunkBytes = RaisedBytes,
            WindowBytes = RaisedWindowBytes,
            MaximumPayloadBytes = RaisedPayloadBytes,
        };
        var request = JsonSerializer.SerializeToElement(new string('a', 19_999_998));

        Assert.Equal(20_000_000, JsonSerializer.SerializeToUtf8Bytes(request).Length);

        await using var wiring = new Keyword.BeadWiring<object>(KeywordOptionsOf(new KeywordRun
        {
            Port = PortOf(),
            Server = new ServerOptions { Limits = limits },
            Transport = new WebSocketTransportServerOptions { MaximumMessageBytes = RaisedBytes },
            Client = new WebSocketClientOptions { Limits = limits },
        }));

        await wiring.Start();

        // * a few bytes back: the request's length
        var answered = await wiring.Clients.WebSocket.Async.Report(request, new RequestOptions { CancellationToken = TestContext.Current.CancellationToken });

        Assert.Equal(20_000_000, answered.GetProperty("length").GetInt32());
    }

    [Fact]
    public async Task A_wiring_asks_each_service_what_it_offers_once_given_its_server_then_its_resolvers_given_what_it_sends()
    {
        var asked = new List<(string By, object Given)>();

        await using var wiring = new Keyword.BeadWiring<object>(KeywordOptionsOf(new KeywordRun
        {
            Port = PortOf(),
            Async = (server) =>
            {
                asked.Add(("server", server));

                // * its dependencies made of its server's sessions, by which its resolver signs its
                // caller in
                var dependencies = new SignInDependencies(server.Sessions);

                return new Keyword.BeadWiringAsyncOffer
                {
                    Options = new ServiceServerOptions<Keyword.AsyncProcedures>(),
                    Resolvers = (sends) =>
                    {
                        asked.Add(("resolvers", sends));

                        return new Keyword.AsyncResolvers { Report = SignIn(dependencies, sends) };
                    },
                };
            },
        }));

        Assert.Equal(["server", "resolvers"], asked.Select((ask) =>
        {
            return ask.By;
        }));
        Assert.Same(wiring.Server, asked[0].Given);
        Assert.Same(wiring.Services.Async.Outbound, asked[1].Given);

        await wiring.Start();

        var name = JsonSerializer.SerializeToElement("ada");
        var answered = await wiring.Clients.WebSocket.Async.Report(name, new RequestOptions { CancellationToken = TestContext.Current.CancellationToken });

        Assert.Equal("ada", answered.GetProperty("as").GetString());
        Assert.Equal(["ada"], wiring.Server.Sessions.GetAll().Select((session) =>
        {
            return session.Data;
        }));
        // * asked once, whatever ran since
        Assert.Equal(2, asked.Count);
    }

    [Fact]
    public async Task A_wirings_report_hears_each_report_once_as_one_line_beside_a_listener_of_the_applications_own()
    {
        var port = PortOf();
        var reports = Channel.CreateUnbounded<PartReport>();
        var own = new ConcurrentQueue<string>();

        await using var wiring = new Keyword.BeadWiring<object>(KeywordOptionsOf(new KeywordRun
        {
            Port = port,
            Async = Throwing,
            Notify = (_, _) =>
            {
                throw new InvalidOperationException(TwoLines);
            },
            Report = (report) =>
            {
                Assert.True(reports.Writer.TryWrite(report));
            },
        }));

        wiring.Server.Router.Error += (reason, _) =>
        {
            own.Enqueue(reason.Message);
        };

        await wiring.Start();

        // * its server's router
        await Fails(wiring);

        var failed = await Next(reports.Reader);
        var connectionHandle = Assert.IsType<string>(failed.ConnectionHandle);

        Assert.Equal((connectionHandle + ": one line\\nand another", "server"), (failed.Line, failed.Part));
        Assert.Equal(TwoLines, failed.Error?.Message);
        Assert.Null(failed.Refusal);

        // * its server's transport
        Assert.Equal(HttpStatusCode.Forbidden, await RefusalOf(port));

        var refused = await Next(reports.Reader);

        Assert.Equal(("refused 403 origin-refused", "server"), (refused.Line, refused.Part));
        Assert.Equal(Page, refused.Refusal?.Origin);
        Assert.Null(refused.Error);

        // * its client's router, under its key
        await Assert.ThrowsAsync<FailureException>(() =>
        {
            return wiring.Services.To.To(connectionHandle).Command.Notify("ada", new CommandOptions { CancellationToken = TestContext.Current.CancellationToken });
        });

        var client = await Next(reports.Reader);

        Assert.Equal(("webSocket client: one line\\nand another", "webSocket client"), (client.Line, client.Part));

        // * once each: a second told after its stop would be read here
        await wiring.Stop();
        Assert.False(reports.Reader.TryRead(out _));
        Assert.Equal([TwoLines], own);
    }

    [Fact]
    public async Task A_wirings_report_that_throws_is_told_no_more_than_a_refusals_own_throw_and_the_wiring_goes_on()
    {
        var port = PortOf();
        var reports = Channel.CreateUnbounded<PartReport>();

        await using var wiring = new Keyword.BeadWiring<object>(KeywordOptionsOf(new KeywordRun
        {
            Port = port,
            Async = Throwing,
            Report = (report) =>
            {
                Assert.True(reports.Writer.TryWrite(report));

                throw new InvalidOperationException("its own");
            },
        }));

        await wiring.Start();

        // * thrown on an error, dropped; on a refusal, told once more as an error of no connection
        await Fails(wiring);
        Assert.NotNull((await Next(reports.Reader)).ConnectionHandle);
        Assert.Equal(HttpStatusCode.Forbidden, await RefusalOf(port));
        Assert.Equal("refused 403 origin-refused", (await Next(reports.Reader)).Line);
        Assert.Equal("no connection: its own", (await Next(reports.Reader)).Line);

        // * the call after them is answered as the first was
        await Fails(wiring);
        Assert.NotNull((await Next(reports.Reader)).ConnectionHandle);
        await wiring.Stop();
        Assert.False(reports.Reader.TryRead(out _));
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
        // ! the gateway's port stays unchecked: its start was never reached, so any test may hold it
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
