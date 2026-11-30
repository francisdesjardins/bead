namespace Bead;

/// <summary>
/// A client over the transport it is given: its three layers, bottom up — the transport, the router
/// built on it, the services built on the router — all on its transport's clock. The TypeScript
/// side's <c>createClient</c>. Its transport connects as its own options say, through
/// <see cref="Transport"/>.
/// </summary>
/// <example>
/// <code>
/// await using var client = new Client&lt;BrokerTransportClient&gt;(participant.Client());
///
/// await client.Transport.Connect(new BrokerTransportClientConnectOptions { Server = name });
/// </code>
/// </example>
public sealed class Client<TTransport> : IClient
    where TTransport : IClientTransport
{
    // ends with the client: a reconnection it started must not outlive it
    private readonly CancellationTokenSource _lifetime = new();

    /// <summary>A client on <paramref name="transport"/>, connected or not.</summary>
    public Client(TTransport transport, ClientOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(transport);

        Transport = transport;
        Router = new RouterClient(transport, new RouterClientOptions
        {
            Credential = options?.Credential,
            Credentials = options?.Credentials,
            Limits = options?.Limits,
            MetricsRegistry = options?.MetricsRegistry,
            Intake = options?.Intake,
        });
        Services = new ServiceManager(Router);
    }

    /// <summary>Its transport.</summary>
    public TTransport Transport { get; }

    /// <summary>Its router.</summary>
    public RouterClient Router { get; }

    /// <summary>Its services.</summary>
    public IServiceManagerClient Services { get; }

    /// <summary>Closes its transport's connection, as its transport's <see cref="IRouterClientTransport.CloseConnection"/> does.</summary>
    public Task Disconnect(TransportClientDisconnectOptions? options = null)
    {
        return Transport.CloseConnection(options);
    }

    /// <summary>
    /// Reconnects its transport, as its transport's <see cref="IClientTransport.Reconnect"/> does; a
    /// dispose cancels it, as the token given does.
    /// </summary>
    public async Task Reconnect(TransportClientReconnectOptions? options = null)
    {
        var reconnect = options ?? new TransportClientReconnectOptions();

        using var cancelling = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token, reconnect.CancellationToken);

        await Transport.Reconnect(reconnect with { CancellationToken = cancelling.Token });
    }

    /// <summary>
    /// Cancels a reconnection under way, so none reopens a connection nothing owns; then takes its
    /// layers apart in the reverse of the order they were built in: the router rejects what still
    /// waits, as disposed, then the transport closes.
    /// </summary>
    public async ValueTask DisposeAsync()
    {
        await _lifetime.CancelAsync();
        Router.Dispose();
        await Transport.DisposeAsync();
    }
}
