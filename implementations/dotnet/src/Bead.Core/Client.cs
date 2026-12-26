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
    // its first dispose, which every later one settles with
    private readonly Lock _gate = new();
    private Task? _disposed;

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
    /// waits, as disposed, then the transport closes, once its router's own dispose ran, so a call
    /// made before it goes (spec 9.1). Each layer is let go of whatever the one before it threw, and it
    /// fails with the first failure: what the transport threw as the router let go of it, or what its
    /// own dispose failed with. A later dispose settles with the first and gives its outcome.
    /// </summary>
    public ValueTask DisposeAsync()
    {
        var disposing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        lock (_gate)
        {
            if (_disposed is { } shared)
            {
                return new ValueTask(shared);
            }

            _disposed = disposing.Task;
        }

        _ = Disposing(disposing);

        return new ValueTask(disposing.Task);
    }

    // its dispose's body, run once, outside its gate: what it gives settles every dispose
    private async Task Disposing(TaskCompletionSource disposed)
    {
        try
        {
            await Steps.AwaitEach(
            [
                EndLifetime,
                () =>
                {
                    return Router.DisposeAsync().AsTask();
                },
                () =>
                {
                    return Transport.DisposeAsync().AsTask();
                },
            ]);
            disposed.SetResult();
        }
        catch (Exception reason)
        {
            disposed.SetException(reason);
        }
    }

    // ! within the dispose's call, never posted: a reconnection it started makes no attempt after it
    [System.Diagnostics.CodeAnalysis.SuppressMessage(
        "Usage",
        "VSTHRD103:Call async methods when in an async method",
        Justification = "a reconnection it started has its token cancelled before the dispose returns; CancelAsync would cancel it later, and its transport could start an attempt after the dispose")]
    private Task EndLifetime()
    {
        _lifetime.Cancel();

        return Task.CompletedTask;
    }
}
