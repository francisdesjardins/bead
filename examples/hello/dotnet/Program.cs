// HelloService's C# server, its gateway and its client over the wiring beadc writes: each port read
// from the environment, a loopback default for each; the calls made; then served until SIGINT or
// SIGTERM.
using System.Collections.Concurrent;
using System.Globalization;
using System.Runtime.InteropServices;
using Bead;
using Bead.Transcoding.Http;
using Bead.Transport.WebSockets;
using Hello;
using Hello.Commands;
using Hello.Resolvers;
using Hello.V1;

// * the run: its last error a line, and exit 1
try
{
    var wiring = new BeadWiring<object>(new BeadWiringOptions<object>
    {
        Services = new BeadWiringServices<object>
        {
            Hello = new BeadWiringHelloService<object>
            {
                Server = (server) =>
                {
                    var dependencies = new Dependencies(new ConcurrentDictionary<string, bool>());

                    server.Transport.Close += (_, connectionHandle) =>
                    {
                        dependencies.Greeted.TryRemove(connectionHandle, out var _);
                    };

                    return new()
                    {
                        Options = HelloResolversOf.ServerOptions(dependencies),
                        Resolvers = (hello) =>
                        {
                            return HelloResolversOf.Of(dependencies, hello);
                        },
                    };
                },
                Commands = (hello) =>
                {
                    return HelloCommandsOf.Of(new CommandDependencies(new ConcurrentQueue<string>(["Ada"])), hello);
                },
                // at a window of 1: each tick comes once the callback before it settled
                Client = new ServiceClientOptions<HelloProcedures> { Windows = new HelloWindows { CountDown = 1 } },
            },
        },
        Transports = new BeadWiringTransports
        {
            Server = new BeadWiringServerTransports
            {
                WebSocket = new BeadWiringWebSocketServer
                {
                    Transport = new WebSocketTransportServerOptions(),
                    Start = new TransportServerStartOptions { Address = "127.0.0.1", Port = PortOf("BEAD_WEB_SOCKET_LISTEN_PORT", 8411) },
                },
            },
            Client = new BeadWiringClientTransports
            {
                WebSocket = new BeadWiringWebSocketClient
                {
                    Connect = new WebSocketTransportClientConnectOptions { Host = "127.0.0.1", Port = PortOf("BEAD_WEB_SOCKET_PORT", 8411) },
                },
            },
            Gateway = new BeadWiringGateway
            {
                Start = new HttpGatewayStartOptions { Address = "127.0.0.1", Port = PortOf("BEAD_GATEWAY_LISTEN_PORT", 8413) },
            },
        },
    });

    // * what each part reports, a line each: the server's router and its transport, the gateway,
    // then the client's
    wiring.Server.Router.Error += (reason, connectionHandle) =>
    {
        Report($"{connectionHandle ?? "no connection"}: {ErrorLine.Of(reason)}");
    };
    wiring.Server.Transport.Error += (reason, connectionHandle) =>
    {
        Report($"{connectionHandle ?? "no connection"}: {ErrorLine.Of(reason)}");
    };
    wiring.Server.Transport.Refusal += (refusal) =>
    {
        Report($"refused {refusal.Status} {refusal.Reason}");
    };
    wiring.Gateway.Error += (reason) =>
    {
        Report($"gateway: {ErrorLine.Of(reason)}");
    };
    wiring.Clients.WebSocket.Client.Router.Error += (reason) =>
    {
        Report($"client: {ErrorLine.Of(reason)}");
    };
    wiring.Clients.WebSocket.Client.Transport.Error += (reason) =>
    {
        Report($"client: {ErrorLine.Of(reason)}");
    };

    var stopping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

    void Stop(PosixSignalContext context)
    {
        context.Cancel = true;
        stopping.TrySetResult();
    }

    using var interrupt = PosixSignalRegistration.Create(PosixSignal.SIGINT, Stop);
    using var terminate = PosixSignalRegistration.Create(PosixSignal.SIGTERM, Stop);

    async Task Serve()
    {
        var addresses = await wiring.Start();

        Calls.Say($"webSocket listens at {addresses.Server.WebSocket.Address}:{addresses.Server.WebSocket.Port}");
        Calls.Say($"gateway listens at {addresses.Gateway.Address}:{addresses.Gateway.Port}");
        await Calls.CallHello(wiring.Clients.WebSocket.Hello);
        await stopping.Task;
    }

    // ! the first of the two: a call its peer never answers keeps no signal waiting
    var ended = await Task.WhenAny(Serve(), stopping.Task);

    // * stopped after a start that failed too, whose reason comes before the stop's
    var stopped = wiring.Stop();

    await Task.WhenAny(stopped);
    await ended;
    await stopped;
}
catch (Exception exception)
{
    Report($"hello: {ErrorLine.Of(exception)}");
    Environment.ExitCode = 1;
}

static void Report(string line)
{
    Console.Error.Write($"{line}\n");
}

static int PortOf(string name, int fallback)
{
    var given = Environment.GetEnvironmentVariable(name);

    if (given is null)
    {
        return fallback;
    }

    if (!int.TryParse(given, NumberStyles.None, CultureInfo.InvariantCulture, out var port) || port is < 1 or > 65_535)
    {
        throw new ArgumentException($"{name} is a port, from 1 to 65535");
    }

    return port;
}
