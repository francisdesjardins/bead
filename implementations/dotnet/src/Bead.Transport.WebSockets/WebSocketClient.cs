namespace Bead.Transport.WebSockets;

/// <summary>A WebSocket client's options: its transport's, and its router's limits.</summary>
public sealed record WebSocketClientOptions
{
    /// <summary>The transport's options: its clock is every layer's.</summary>
    public WebSocketTransportClientOptions? Transport { get; init; }

    /// <summary>
    /// What its router reads, writes and holds by: judged as the client is built, the JWT floor among
    /// them, before its message bound and its transport's options (spec 12.2, 15.3).
    /// </summary>
    public RouterLimits? Limits { get; init; }
    /// <summary>
    /// The credential every call presents by default, which its router keeps as its
    /// <see cref="RouterClient.Credential"/>: a JWT, or an ELSEWHERE with what its transport carries
    /// beside each request; none when not given.
    /// </summary>
    public Credential? Credential { get; init; }

    /// <summary>Gives the access token its connection authenticates with (spec 13.14); none, and it stays anonymous.</summary>
    public Func<AccessTokenAsk, ValueTask<string?>>? AccessToken { get; init; }

    /// <summary>What its router resolves a command presenting a JWT or an ELSEWHERE with, as a server does.</summary>
    public Credentials? Credentials { get; init; }

    /// <summary>
    /// What its router counts its calls and its notifications into, as its own option of that name
    /// says; none counts nothing.
    /// </summary>
    public MetricsRegistry? MetricsRegistry { get; init; }

    /// <summary>
    /// What its router holds untaken of what its server sent, past which it pauses its transport
    /// (spec 15.12), as its own option of that name says: <see cref="IntakeLimits.Default"/> when
    /// none.
    /// </summary>
    public IntakeLimits? Intake { get; init; }
}

/// <summary>
/// A client over WebSocket: its three layers, bottom up — the transport, the router built on it,
/// the services built on the router — each one Bead's TypeScript client has, all on its
/// transport's clock. What an application
/// starts from.
/// </summary>
public sealed class WebSocketClient : IClient<WebSocketTransportClient>, IClientLife
{
    // * its layers, their lifetime and their dispose: a client over the transport it builds
    private readonly Client<WebSocketTransportClient> _client;

    /// <summary>
    /// A client, not yet connected. A message is an envelope at most — its limits' — unless its
    /// transport's options say more, up to 1,073,741,823 bytes; a message limit below its envelope
    /// limit, or past that, is an <see cref="ArgumentException"/>: the socket would cut off envelopes
    /// the router takes.
    /// </summary>
    public WebSocketClient(WebSocketClientOptions? options = null)
    {
        // * its limits judged first, the JWT floor among them, then its message bound, before any
        // other option of its transport (spec 12.2, 15.3)
        var limits = (options?.Limits ?? RouterLimits.Default).Validate();

        CredentialResolver.AssertLimits(limits, CredentialResolver.IsJwtSide(options?.Credentials, options?.Credential));

        var transport = options?.Transport ?? new WebSocketTransportClientOptions();
        var maximumMessageBytes = WebSocketConnection.AssertMessageBytes(transport.MaximumMessageBytes ?? limits.MaximumEnvelopeBytes, limits.MaximumEnvelopeBytes);

        _client = new Client<WebSocketTransportClient>(
            new WebSocketTransportClient(transport with { MaximumMessageBytes = maximumMessageBytes }),
            new ClientOptions
            {
                Credential = options?.Credential,
                AccessToken = options?.AccessToken,
                Credentials = options?.Credentials,
                Limits = limits,
                MetricsRegistry = options?.MetricsRegistry,
                Intake = options?.Intake,
            });
    }

    /// <summary>Its transport.</summary>
    public WebSocketTransportClient Transport
    {
        get
        {
            return _client.Transport;
        }
    }

    /// <summary>Its router.</summary>
    public RouterClient Router
    {
        get
        {
            return _client.Router;
        }
    }

    /// <summary>Its services.</summary>
    public IServiceManagerClient Services
    {
        get
        {
            return _client.Services;
        }
    }

    bool IClientLife.IsDisposed
    {
        get
        {
            return ((IClientLife)_client).IsDisposed;
        }
    }

    /// <summary>Connects its transport, as <see cref="WebSocketTransportClient.Connect"/> does.</summary>
    public Task Connect(WebSocketTransportClientConnectOptions options)
    {
        return _client.Connect(options);
    }

    /// <summary>Closes its transport's connection, as <see cref="WebSocketTransportClient.CloseConnection"/> does.</summary>
    public Task Disconnect(TransportClientDisconnectOptions? options = null)
    {
        return _client.Disconnect(options);
    }

    /// <summary>
    /// Reconnects its transport, as <see cref="WebSocketTransportClient.Reconnect"/> does; a dispose
    /// cancels it, as the token given does.
    /// </summary>
    public Task Reconnect(TransportClientReconnectOptions? options = null)
    {
        return _client.Reconnect(options);
    }

    /// <summary>
    /// Takes its layers apart as <see cref="Client{TTransport}.DisposeAsync"/> does: a reconnection
    /// under way cancelled, then its router, then its transport once its router's own dispose ran,
    /// so a call made before it goes (spec 9.1). A later dispose settles with the first.
    /// </summary>
    public ValueTask DisposeAsync()
    {
        return _client.DisposeAsync();
    }
}
