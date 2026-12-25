using System.Net.Security;

namespace Bead;

/// <summary>What a handler of Bead's own sets beyond what each sets: .NET's default for each member left none.</summary>
internal sealed record OwnHandlerOptions
{
    /// <summary>How long a pooled connection lives.</summary>
    public TimeSpan? PooledConnectionLifetime { get; init; }

    /// <summary>How long a pooled connection goes unused before its pool closes it.</summary>
    public TimeSpan? PooledConnectionIdleTimeout { get; init; }

    /// <summary>Whether it keeps cookies.</summary>
    public bool? UseCookies { get; init; }

    /// <summary>Its TLS options.</summary>
    public SslClientAuthenticationOptions? SslOptions { get; init; }
}

/// <summary>
/// Where every <see cref="SocketsHttpHandler"/> of Bead's own is built: one that follows no redirect,
/// connects a host on the loopback through no proxy (<see cref="LoopbackBypassProxy"/>), and lays the
/// TLS of a domain with a final dot in its connect callback (<see cref="SecuredConnect"/>, spec 13.4).
/// </summary>
internal static class OwnHandler
{
    /// <summary>
    /// A handler that connects through <paramref name="connect"/>, a callback of
    /// <see cref="HappyEyeballs"/>, with the settings <paramref name="options"/> gives.
    /// </summary>
    public static SocketsHttpHandler Of(Func<SocketsHttpConnectionContext, CancellationToken, ValueTask<Stream>> connect, OwnHandlerOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(connect);

#pragma warning disable RS0030 // the one handler of Bead's own built: here its connect lays a dotted host's TLS
        var handler = new SocketsHttpHandler { AllowAutoRedirect = false, Proxy = LoopbackBypassProxy.Instance };
#pragma warning restore RS0030

        if (options?.PooledConnectionLifetime is { } lifetime)
        {
            handler.PooledConnectionLifetime = lifetime;
        }

        if (options?.PooledConnectionIdleTimeout is { } idleTimeout)
        {
            handler.PooledConnectionIdleTimeout = idleTimeout;
        }

        if (options?.UseCookies is { } useCookies)
        {
            handler.UseCookies = useCookies;
        }

        if (options?.SslOptions is { } sslOptions)
        {
            handler.SslOptions = sslOptions;
        }

        // * set once built: its callback reads its TLS options at each connect
        handler.ConnectCallback = SecuredConnect.Over(handler, connect);

        return handler;
    }
}
