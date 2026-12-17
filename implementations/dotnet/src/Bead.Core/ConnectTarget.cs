using System.Globalization;

namespace Bead;

/// <summary>
/// The host and the port a transport client over HTTP or over a WebSocket connects to, read once
/// before anything of its connect moves (spec 13.4, 15.15): what it judges, dials, names and hands
/// on.
/// </summary>
internal sealed class ConnectTarget
{
    // constants

    // the highest port, TCP's 16-bit field (RFC 9293 §3.1)
    private const int HighestPort = 65_535;

    // helpers

    private ConnectTarget(string host, int port)
    {
        Host = host;
        Bare = host.StartsWith('[') ? host[1..^1] : host;
        Port = port;
        IsLoopback = TransportSecurity.IsLoopbackRead(host);
        IsLocalhostName = TransportSecurity.IsLocalhostNameRead(host);
    }

    // definition

    /// <summary>The host as its URL writes it, an IPv6 address in brackets: <c>127.1</c> as <c>127.0.0.1</c>.</summary>
    public string Host { get; }

    /// <summary>The host as <see cref="Host"/> writes it, an IPv6 address out of its brackets.</summary>
    public string Bare { get; }

    /// <summary>The port, a whole number from 0 to 65,535.</summary>
    public int Port { get; }

    /// <summary>Whether the host is on the loopback, judged as without TLS (spec 13.4).</summary>
    public bool IsLoopback { get; }

    /// <summary>Whether the host is a localhost name, which its dialer connects to the loopback itself.</summary>
    public bool IsLocalhostName { get; }

    /// <summary>
    /// The target a connect reaches, read once: first its port, a whole number from 0 to 65,535,
    /// then its host, read as the WHATWG URL Standard's host parser reads a special scheme's host
    /// (spec 13.4), one that holds a <c>:</c> and does not open with <c>[</c> read in brackets as an
    /// IPv6 address (RFC 3986 §3.2.2). A port out of that range is an
    /// <see cref="ArgumentOutOfRangeException"/>, as a connect's timeout is. A host the parser fails
    /// on, or one .NET's <see cref="Uri"/> cannot hold, <c>a..localhost</c> among them, is a
    /// <see cref="ConnectException"/> that names nothing of it and carries no inner exception.
    /// </summary>
    [System.Diagnostics.CodeAnalysis.SuppressMessage(
        "Usage",
        "CA2208:Instantiate argument exceptions correctly",
        Justification = "a port is refused by the option its connect was given, Port, as Clocks.AssertHeld names a timeout's")]
    public static ConnectTarget Of(string host, int port)
    {
        ArgumentNullException.ThrowIfNull(host);

        if (port is < 0 or > HighestPort)
        {
            throw new ArgumentOutOfRangeException(nameof(Port), string.Create(CultureInfo.InvariantCulture, $"a connect's port is a whole number from 0 to {HighestPort}, not {port}"));
        }

        // ! a fresh refusal, never the reading's: an ArgumentException that named the host would
        // carry a password written before an @
        if (UrlHost.Parse(TransportSecurity.BracketedOf(host)) is not { } read
            || !Uri.TryCreate($"http://{read}:{port.ToString(CultureInfo.InvariantCulture)}/", UriKind.Absolute, out _))
        {
            throw new ConnectException(TransportSecurity.NoHost);
        }

        return new ConnectTarget(read, port);
    }
}
