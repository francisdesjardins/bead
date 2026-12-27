namespace Bead;

/// <summary>What a client does with its transport's own options, which its transport's type gives.</summary>
public static class ClientExtensions
{
    /// <summary>
    /// Connects <paramref name="client"/>'s transport, as its
    /// <see cref="IClientTransport{TConnectOptions}.Connect"/> does. Refused with an
    /// <see cref="ObjectDisposedException"/> once the client's dispose was called, before anything
    /// moves; one under way as it is called ends by its transport's dispose, disposed as it connected
    /// (spec 15.15).
    /// </summary>
    /// <typeparam name="TConnectOptions">Its transport's connect options.</typeparam>
    public static Task Connect<TConnectOptions>(this IClient<IClientTransport<TConnectOptions>> client, TConnectOptions options)
    {
        ArgumentNullException.ThrowIfNull(client);

        return Connecting(client, options);
    }

    // refuses what is made of `client` once its dispose was called (spec 15.15)
    internal static void ThrowIfDisposed(IClient client)
    {
        if (client is IClientLife { IsDisposed: true })
        {
            throw new ObjectDisposedException(null, "the client is disposed");
        }
    }

    private static async Task Connecting<TConnectOptions>(IClient<IClientTransport<TConnectOptions>> client, TConnectOptions options)
    {
        ThrowIfDisposed(client);

        await client.Transport.Connect(options);
    }
}
