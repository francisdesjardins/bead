using System.Net;
using System.Net.Security;
using System.Security.Authentication;

namespace Bead;

/// <summary>
/// The connect of a handler Bead builds. It lays the TLS of a secure request to a domain with a
/// final dot itself, and names the server without that dot (spec 13.4, RFC 6066 §3). The handler
/// keeps a stream its connect callback returns as it is, and lays no TLS of its own on it. Its own
/// TLS would send the host it read as the server name, dot and all, on Unix. Every other connect is
/// the handler's own.
/// </summary>
internal static class SecuredConnect
{
    /// <summary>
    /// The name to lay a connect's TLS with, for <paramref name="request"/> dialed at
    /// <paramref name="endpoint"/>: <see cref="UrlHost.TlsServerNameOf"/> of its host, where the
    /// request is secure, <c>https</c> or <c>wss</c>, no CONNECT, dialed at its own host and port, and
    /// that host a domain with a final dot. None otherwise, and the handler lays the TLS: an address,
    /// a name without the dot, a request in the clear, or a dial to a proxy.
    /// </summary>
    public static string? NameOf(HttpRequestMessage request, DnsEndPoint endpoint)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(endpoint);

        // ! a tunnel's CONNECT carries its proxy as its URI: a proxy written with a final dot would
        // otherwise meet every other condition, and the pool lays the proxy's TLS itself
        if (request.RequestUri is not { IsAbsoluteUri: true } uri || uri.Scheme is not ("https" or "wss") || request.Method == HttpMethod.Connect)
        {
            return null;
        }

        if (!string.Equals(endpoint.Host, uri.IdnHost, StringComparison.OrdinalIgnoreCase) || endpoint.Port != uri.Port)
        {
            return null;
        }

        return UrlHost.TlsServerNameOf(endpoint.Host) is { } name && !string.Equals(name, endpoint.Host, StringComparison.Ordinal) ? name : null;
    }

    /// <summary>
    /// A connect callback over <paramref name="connect"/>: its stream as it is, or under TLS laid
    /// here where <see cref="NameOf"/> gives a name, with <paramref name="handler"/>'s TLS options as
    /// they stand at that connect. A handshake that fails here ends in an
    /// <see cref="AuthenticationException"/>, or a cancellation, which the pool reports as a
    /// <see cref="HttpRequestError.SecureConnectionError"/>, as it reports its own.
    /// </summary>
    public static Func<SocketsHttpConnectionContext, CancellationToken, ValueTask<Stream>> Over(SocketsHttpHandler handler, Func<SocketsHttpConnectionContext, CancellationToken, ValueTask<Stream>> connect)
    {
        ArgumentNullException.ThrowIfNull(handler);
        ArgumentNullException.ThrowIfNull(connect);

        return async (context, cancellationToken) =>
        {
            ArgumentNullException.ThrowIfNull(context);

            var name = NameOf(context.InitialRequestMessage, context.DnsEndPoint);
            var stream = await connect(context, cancellationToken);

            if (name is null)
            {
                return stream;
            }

            var secured = new SslStream(stream, leaveInnerStreamOpen: false);

            try
            {
                await secured.AuthenticateAsClientAsync(CopyOf(handler.SslOptions, name), cancellationToken);
            }
            catch (Exception reason) when (reason is not (OperationCanceledException or AuthenticationException))
            {
                await secured.DisposeAsync();

                throw new AuthenticationException(reason.Message, reason);
            }
            catch
            {
                await secured.DisposeAsync();

                throw;
            }

            return secured;
        };
    }

    /// <summary>
    /// A copy of <paramref name="given"/> naming <paramref name="targetHost"/>, every settable member
    /// carried but the target host and the application protocols, left none as the pool leaves them
    /// for HTTP/1.1, which every request of Bead's handlers is.
    /// </summary>
    public static SslClientAuthenticationOptions CopyOf(SslClientAuthenticationOptions given, string targetHost)
    {
        ArgumentNullException.ThrowIfNull(given);

        // ! a member .NET adds is carried here too: SecuredConnectTests holds this list to the type's
        var copy = new SslClientAuthenticationOptions
        {
            AllowRenegotiation = given.AllowRenegotiation,
            AllowTlsResume = given.AllowTlsResume,
            CertificateChainPolicy = given.CertificateChainPolicy,
            CertificateRevocationCheckMode = given.CertificateRevocationCheckMode,
            CipherSuitesPolicy = given.CipherSuitesPolicy,
            ClientCertificateContext = given.ClientCertificateContext,
            ClientCertificates = given.ClientCertificates,
            EnabledSslProtocols = given.EnabledSslProtocols,
            EncryptionPolicy = given.EncryptionPolicy,
            LocalCertificateSelectionCallback = given.LocalCertificateSelectionCallback,
            RemoteCertificateValidationCallback = given.RemoteCertificateValidationCallback,
            TargetHost = targetHost,
        };

        // the padding a handshake allows is set where the platform's TLS reads it
        if (OperatingSystem.IsWindows() || OperatingSystem.IsLinux())
        {
            copy.AllowRsaPkcs1Padding = given.AllowRsaPkcs1Padding;
            copy.AllowRsaPssPadding = given.AllowRsaPssPadding;
        }

        return copy;
    }
}
