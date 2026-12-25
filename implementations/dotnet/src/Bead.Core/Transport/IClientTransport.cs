namespace Bead;

/// <summary>
/// A client's transport, whatever it runs over: what its router takes, a reconnection with the
/// options of its last connect, and a dispose that closes it. Its connect is its own, with its own
/// options, so a <see cref="Client{TTransport}"/> leaves it to its transport. Its dispose is final
/// (spec 15.15): it cancels a reconnection under way, as that reconnection's token does, closes an
/// open connection cleanly, as <see cref="IRouterClientTransport.CloseConnection"/> does, cuts short
/// a disconnect still waiting on its server, raising that close once before it settles, and lets
/// go of what it holds, a connect under way failing. It ends Closed once it settles, whatever its
/// state before it, one never connected among them. A connect or a reconnect after it is refused
/// with an <see cref="ObjectDisposedException"/>, and a later dispose settles with the first.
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
