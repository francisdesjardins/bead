namespace Bead;

/// <summary>
/// A client's transport, whatever it runs over: what its router takes, a reconnection with the
/// options of its last connect, and a dispose that closes it. Its connect is its own, with its own
/// options, so a <see cref="Client{TTransport}"/> leaves it to its transport.
/// </summary>
public interface IClientTransport : IRouterClientTransport, IAsyncDisposable
{
    /// <summary>
    /// Connects anew with the options of its last connect, as the transport's own reconnection
    /// says; the method, where <see cref="IRouterClientTransport.Reconnect"/> is the event it raises
    /// as it starts.
    /// </summary>
    new Task Reconnect(TransportClientReconnectOptions? options = null);
}
