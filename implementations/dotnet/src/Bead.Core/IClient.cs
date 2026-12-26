namespace Bead;

/// <summary>
/// A client of Bead over any transport: its layers, and what every client's transport does but
/// connect, whose options are its transport's own: <see cref="IClient{TTransport}"/> names it.
/// </summary>
public interface IClient : IAsyncDisposable
{
    /// <summary>Its router.</summary>
    RouterClient Router { get; }

    /// <summary>Its services.</summary>
    IServiceManagerClient Services { get; }

    /// <summary>Closes its transport's connection.</summary>
    Task Disconnect(TransportClientDisconnectOptions? options = null);

    /// <summary>Reconnects its transport; a dispose cancels it, as the token given does.</summary>
    Task Reconnect(TransportClientReconnectOptions? options = null);
}

/// <summary>
/// A client over a transport it names, as the TypeScript side's <c>IClient&lt;Transport&gt;</c>:
/// <see cref="ClientExtensions.Connect"/> connects it, with that transport's own options.
/// </summary>
/// <typeparam name="TTransport">Its transport.</typeparam>
public interface IClient<out TTransport> : IClient
    where TTransport : IClientTransport
{
    /// <summary>Its transport.</summary>
    TTransport Transport { get; }
}

/// <summary>What a client's connect reads of its life: whether its dispose was called.</summary>
internal interface IClientLife
{
    bool IsDisposed { get; }
}
