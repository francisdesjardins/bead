namespace Bead;

/// <summary>
/// Whether a transport is secure (spec 13.4), judged by what it is given, never by what a name
/// resolves to: under TLS, its scheme <c>wss</c> or <c>https</c>; or on the loopback — a client by
/// the host it names, as the WHATWG URL Standard's host parser reads it, <see cref="UrlHost"/>:
/// <c>localhost</c> or a name that ends in <c>.localhost</c>, compared in ASCII lower case, an IPv4
/// address in 127.0.0.0/8, or <c>::1</c>, as the W3C's Secure Contexts judges an origin potentially
/// trustworthy; a server by the address it listens on, an IP address written bare (spec 15.12), in
/// 127.0.0.0/8 or <c>::1</c>, which that parser reads alike. Any other leaves the machine in the
/// clear, which a bearer credential never crosses (RFC 6750 §5.3).
/// </summary>
internal static class TransportSecurity
{
    /// <summary>
    /// The words of a host's refusal, which name nothing of it: one that holds <c>@</c> may carry a
    /// password.
    /// </summary>
    public const string NoHost = "the host given is no host name a client dials";

    /// <summary>Whether a transport given these is secure: under TLS, or its host on the loopback.</summary>
    public static bool IsSecure((bool IsTls, string? Host) given)
    {
        return given.IsTls || (given.Host is { } host && IsLoopback(host));
    }

    /// <summary>
    /// Whether a host is on the loopback as the URL Standard's host parser reads it, an IPv6 one
    /// bracketed first when it is bare: <c>localhost</c>, a name that ends in <c>.localhost</c>, an
    /// IPv4 address in 127.0.0.0/8, <c>127.0.0.1.</c> and <c>127.1</c> among them, or <c>::1</c>;
    /// never <c>localhost.</c>, which the parser keeps as given, nor a host it fails on, one
    /// followed by a space among them, nor an IPv4 address mapped into IPv6, which no origin names
    /// so.
    /// </summary>
    public static bool IsLoopback(string host)
    {
        ArgumentNullException.ThrowIfNull(host);

        return UrlHost.Parse(BracketedOf(host)) is { } parsed && IsLoopbackRead(parsed);
    }

    /// <summary>
    /// Whether a host the URL Standard's host parser has read, <see cref="DialedHost"/>'s, is on the
    /// loopback, as <see cref="IsLoopback"/> judges it: read again by nothing.
    /// </summary>
    public static bool IsLoopbackRead(string parsed)
    {
        ArgumentNullException.ThrowIfNull(parsed);

        var parts = parsed.Split('.');
        var isIPv4 = parts.Length == 4 && parts.All((part) =>
        {
            return part.Length is >= 1 and <= 3 && part.All(char.IsAsciiDigit);
        });

        return parsed == "localhost"
            || parsed.EndsWith(".localhost", StringComparison.Ordinal)
            || parsed == "[::1]"
            || (isIPv4 && parts[0] == "127");
    }

    /// <summary>
    /// A host as the URL Standard's host parser takes it: one that holds a <c>:</c> and does not open
    /// with <c>[</c> is an IPv6 address, read in brackets (RFC 3986 §3.2.2).
    /// </summary>
    public static string BracketedOf(string host)
    {
        ArgumentNullException.ThrowIfNull(host);

        return host.Contains(':', StringComparison.Ordinal) && !host.StartsWith('[') ? $"[{host}]" : host;
    }

    /// <summary>
    /// The host a client dials, judges and names, read once as the URL Standard's host parser reads
    /// a special scheme's host, whatever its URL's scheme (spec 13.4), an IPv6 one bracketed first
    /// when it is bare: <c>127.0.0.1.</c> and <c>127.1</c> read as <c>127.0.0.1</c>,
    /// <c>LOCALHOST</c> as <c>localhost</c>, a percent-escaped host decoded. A host the parser fails
    /// on, <c>foo.123</c> or <c>x%20.localhost</c> among them, is an <see cref="ArgumentException"/>
    /// in the words <see cref="NoHost"/>, which name nothing of it.
    /// </summary>
    public static string DialedHost(string host)
    {
        ArgumentNullException.ThrowIfNull(host);

        return UrlHost.Parse(BracketedOf(host)) ?? throw new ArgumentException(NoHost);
    }

    /// <summary>
    /// Whether a host is a localhost name as the URL Standard's host parser reads it:
    /// <c>localhost</c>, or a name that ends in <c>.localhost</c>, compared in ASCII lower case;
    /// never <c>localhost.</c> nor a name that ends in <c>.localhost.</c>. A client connects such a
    /// name to <c>127.0.0.1</c> and <c>::1</c> and asks no resolver (spec 13.4).
    /// </summary>
    public static bool IsLocalhostName(string host)
    {
        ArgumentNullException.ThrowIfNull(host);

        return UrlHost.Parse(host) is { } parsed && IsLocalhostNameRead(parsed);
    }

    /// <summary>
    /// Whether a host the URL Standard's host parser has read is a localhost name, as
    /// <see cref="IsLocalhostName"/> judges it: read again by nothing.
    /// </summary>
    public static bool IsLocalhostNameRead(string parsed)
    {
        ArgumentNullException.ThrowIfNull(parsed);

        return parsed == "localhost" || parsed.EndsWith(".localhost", StringComparison.Ordinal);
    }
}
