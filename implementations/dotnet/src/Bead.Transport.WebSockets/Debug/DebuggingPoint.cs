namespace Bead.Transport.WebSockets;

/// <summary>What a debugging point is given beside its sources.</summary>
public sealed record DebuggingPointOptions
{
    /// <summary>
    /// What a tool presents to read it: 32 visible ASCII characters at least, of an access token's
    /// grammar (spec 13.13). Whoever holds it reads what the sources tell; the point writes it
    /// nowhere.
    /// </summary>
    public required string Token { get; init; }

    /// <summary>
    /// The origins whose pages may open it beside <see cref="DebuggingPoint.DevToolsExtensionOrigin"/>:
    /// an extension loaded unpacked has another.
    /// </summary>
    public IReadOnlyList<string> Origins { get; init; } = [];

    /// <summary>Its origins alone: a record writes its members, and a token is written nowhere.</summary>
    public override string ToString()
    {
        return $"{nameof(DebuggingPointOptions)} {{ Origins = [{string.Join(", ", Origins)}] }}";
    }
}

/// <summary>
/// A debugging point (debugging 14; decision 0065): a WebSocket server an application starts, which
/// shows a tool what its sources tell. Nothing of Bead's builds one on its own.
/// </summary>
public static class DebuggingPoint
{
    // constants

    /// <summary>The origin of Bead's DevTools extension, as its store serves it.</summary>
    public const string DevToolsExtensionOrigin = "chrome-extension://pdlhlgpjgmcckfahnhmankffnpjkgplc";

    // definition

    /// <summary>
    /// A debugging point over <paramref name="sources"/>, started as any server is, by its
    /// transport's <c>Start</c>, at the address its application gives: the loopback when it gives
    /// none. An <see cref="ArgumentException"/> for a token too short or off its grammar.
    /// </summary>
    /// <example>
    /// <code>
    /// var sources = new DebugSources();
    ///
    /// sources.Register(ServerDebugSource.Of(server, new DebugSourceOptions { Name = "greeter" }));
    ///
    /// await using var point = DebuggingPoint.Create(sources, new DebuggingPointOptions { Token = token });
    ///
    /// await point.Transport.Start(new TransportServerStartOptions { Port = port });
    /// </code>
    /// </example>
    public static WebSocketServer<string> Create(DebugSources sources, DebuggingPointOptions options)
    {
        ArgumentNullException.ThrowIfNull(sources);
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(options.Token, nameof(options));
        ArgumentNullException.ThrowIfNull(options.Origins, nameof(options));

#pragma warning disable RS0030 // the platform's clock, read where the stack starts
        var clock = TimeProvider.System;
#pragma warning restore RS0030
        var server = new WebSocketServer<string>(new WebSocketServerOptions
        {
            Transport = new WebSocketTransportServerOptions
            {
                Clock = clock,
                Origins = [DevToolsExtensionOrigin, .. options.Origins],
            },
            Server = new ServerOptions
            {
                Credentials = DebuggingToken.CredentialsOf(options.Token, clock),
            },
        });
        var service = new DebuggingService(sources, clock);

        service.Server.Offer(server);
        server.Transport.Close += (_, connectionHandle) =>
        {
            service.Closed(connectionHandle);
        };

        return server;
    }
}
