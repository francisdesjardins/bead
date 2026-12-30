namespace Bead.Transport.Http;

/// <summary>An HTTP client's options: its transport's, and its router's limits.</summary>
public sealed record BeadHttpClientOptions
{
    /// <summary>
    /// The transport's options; the largest answer is the limits' envelope, which they set. Its
    /// clock is every layer's.
    /// </summary>
    public HttpTransportClientOptions? Transport { get; init; }

    /// <summary>
    /// What its router reads, writes and holds by: whole envelopes, and no transfer (see
    /// <see cref="RouterLimits.WholeEnvelopeOf"/>). Judged as the client is built, the JWT floor among
    /// them, before its transport's options (spec 12.2).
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
/// A client over HTTP: its three layers, bottom up — the transport, the router built on it, the
/// services built on the router — all on its transport's clock, one envelope per exchange. It sends no transfer, and a payload is
/// what one envelope holds. It listens for what the server sends of its own — a subscription's
/// notifications, a command — unless its transport is told not to. The TypeScript side's
/// <c>createHTTPClient</c>, named apart from .NET's own <see cref="System.Net.Http.HttpClient"/>.
/// </summary>
/// <example>
/// <code>
/// await using var client = new BeadHttpClient();
///
/// await client.Connect(new HttpTransportClientConnectOptions { Host = host, Port = port });
/// </code>
/// </example>
public sealed class BeadHttpClient : IClient<HttpTransportClient>, IClientLife
{
    // * its layers, their lifetime and their dispose: a client over the transport it builds
    private readonly Client<HttpTransportClient> _client;

    /// <summary>A client, not yet connected.</summary>
    public BeadHttpClient(BeadHttpClientOptions? options = null)
    {
        // * its limits judged first, the JWT floor among them, before its transport's options (spec 12.2)
        var limits = RouterLimits.WholeEnvelopeOf(options?.Limits).Validate();

        CredentialResolver.AssertLimits(limits, CredentialResolver.IsJwtSide(options?.Credentials, options?.Credential));

        _client = new Client<HttpTransportClient>(
            new HttpTransportClient((options?.Transport ?? new HttpTransportClientOptions()) with
            {
                MaximumBodyBytes = limits.MaximumEnvelopeBytes,
            }),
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
    public HttpTransportClient Transport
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

    /// <summary>Connects its transport, as <see cref="HttpTransportClient.Connect"/> does.</summary>
    public Task Connect(HttpTransportClientConnectOptions options)
    {
        return _client.Connect(options);
    }

    /// <summary>Closes its transport's connection, as <see cref="HttpTransportClient.CloseConnection"/> does.</summary>
    public Task Disconnect(TransportClientDisconnectOptions? options = null)
    {
        return _client.Disconnect(options);
    }

    /// <summary>
    /// Reconnects its transport, as <see cref="HttpTransportClient.Reconnect"/> does; a dispose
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
