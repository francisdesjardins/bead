using System.Globalization;
using System.Text;

namespace Bead;

/// <summary>
/// What HTTP refuses of a request's fields that Kestrel hands on (spec 15.12): a
/// <c>Content-Length</c> beside a <c>Transfer-Encoding</c> over HTTP/1.x, a
/// <c>Transfer-Encoding</c> that lists a coding before its <c>chunked</c>, anything after its first
/// <c>chunked</c> or that an HTTP/1.0 request carries, and the connection-specific fields over
/// HTTP/2, which every server judges before anything else of the request; and, last of HTTP's own
/// refusals, an <c>Expect</c> other than <c>100-continue</c> alone.
/// </summary>
internal static class RequestFields
{
    private static readonly ConnectionEncoding Connection = new();

    /// <summary>
    /// How a server of Bead's own has Kestrel decode a request's field, by its name: as Latin-1, one
    /// character an octet, as Node reads one, where Kestrel's own UTF-8 refuses an octet that is none.
    /// A <c>Connection</c>, which Kestrel may write again before the application reads it, goes by
    /// <see cref="ConnectionEncoding"/>. A <c>Content-Length</c> is Kestrel's own to read,
    /// <see langword="null"/>.
    /// </summary>
    public static Encoding? EncodingOf(string name)
    {
        ArgumentNullException.ThrowIfNull(name);

        // ! under an encoding given for it, whichever, Kestrel takes a VT, a FF or a NUL beside a
        // Content-Length's digits, and throws past twenty octets, its connection cut without a word
        if (name.Equals("content-length", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        return name.Equals("connection", StringComparison.OrdinalIgnoreCase) ? Connection : Encoding.Latin1;
    }

    /// <summary>
    /// The connection-specific fields that make a request over HTTP/2 malformed (RFC 9113 §8.2.2)
    /// and that Kestrel hands on: a <c>connection</c>, and a <c>te</c> but <c>trailers</c>, it
    /// refuses itself.
    /// </summary>
    public static readonly string[] ConnectionSpecific = ["transfer-encoding", "keep-alive", "proxy-connection", "upgrade"];

    /// <summary>
    /// Whether a request over HTTP/1.x carried a <c>Content-Length</c> beside its
    /// <c>Transfer-Encoding</c>, as Kestrel hands it on: its <c>Transfer-Encoding</c>'s lines and its
    /// <c>X-Content-Length</c>'s, both there.
    /// </summary>
    public static bool HasLengthBesideTransferEncoding(IReadOnlyList<string?> transferEncoding, IReadOnlyList<string?> xContentLength)
    {
        ArgumentNullException.ThrowIfNull(transferEncoding);
        ArgumentNullException.ThrowIfNull(xContentLength);

        // ! Kestrel's Http1MessageBody.For removes a Content-Length beside a Transfer-Encoding,
        // keeps its value in an X-Content-Length and reads the body by the Transfer-Encoding alone,
        // so that field is all that is left of it. A client's own X-Content-Length beside a
        // Transfer-Encoding reads alike, and is refused with it: a false positive. Kestrel closes
        // such a connection itself only since dotnet/aspnetcore#66671, in 10.0.10, and not under
        // its switch AllowKeepAliveAfterCLTE, so the refusal's own connection: close closes it
        return transferEncoding.Count > 0 && xContentLength.Count > 0;
    }

    /// <summary>
    /// Whether a request's <c>Transfer-Encoding</c>, its field lines as they came, frames its body
    /// as spec 15.12 takes it: none at all; or, over HTTP/1.1, a list whose one coding is
    /// <c>chunked</c>, in any ASCII case, its last element (RFC 9112 §6.3 item 4). An empty element
    /// before it is ignored (RFC 9110 §5.6.1.2). A coding before it is one no side decodes (RFC 9112
    /// §6.1), and anything after it, another <c>chunked</c> or an empty element among it, is not
    /// taken. One an HTTP/1.0 request carries is none either, its framing faulty (RFC 9112 §6.1). A
    /// request whose <c>Transfer-Encoding</c> is not taken is answered 400 unmarked and its
    /// connection closed, before anything else of it is judged.
    /// </summary>
    public static bool IsTransferEncodingFramed(string protocol, IReadOnlyList<string?> transferEncoding)
    {
        ArgumentNullException.ThrowIfNull(protocol);
        ArgumentNullException.ThrowIfNull(transferEncoding);

        if (transferEncoding.Count == 0)
        {
            return true;
        }

        var elements = transferEncoding.SelectMany((line) =>
        {
            return (line ?? "").Split(',');
        }).Select((element) =>
        {
            return element.Trim(HostsAndOrigins.FieldWhitespace);
        }).ToList();

        // every element but the last empty, and the last chunked; each line splits into one element
        // at least, so there is a last
        return !string.Equals(protocol, "HTTP/1.0", StringComparison.OrdinalIgnoreCase)
            && HostsAndOrigins.IsAsciiEqual(elements[^1], "chunked")
            && elements.Take(elements.Count - 1).All((element) =>
            {
                return element.Length == 0;
            });
    }

    /// <summary>
    /// Whether an HTTP/2 request names no host as spec 15.12 reads it: no <c>Host</c>, more than one
    /// line, or one empty. Kestrel writes a non-empty <c>:authority</c> into <c>Host</c>, drops an
    /// empty one, keeping a <c>host</c> beside it, and resets two <c>host</c> lines with no
    /// <c>:authority</c>.
    /// </summary>
    public static bool NamesNoHostOverHttp2(string protocol, IReadOnlyList<string?> host)
    {
        ArgumentNullException.ThrowIfNull(protocol);
        ArgumentNullException.ThrowIfNull(host);

        return string.Equals(protocol, "HTTP/2", StringComparison.OrdinalIgnoreCase)
            && (host.Count != 1 || string.IsNullOrEmpty(host[0]));
    }

    /// <summary>
    /// Whether a request's <c>Expect</c>, its field lines as they came, is one spec 15.12 answers 417:
    /// over HTTP/1.1 and HTTP/2, lines that, joined by <c>, </c> (RFC 9110 §5.3), hold a member, a
    /// character other than OWS and commas (RFC 9110 §5.6.1.2), and are not, trimmed of OWS,
    /// <c>100-continue</c> alone in any ASCII case. A list, two lines, and <c>100-continue</c>
    /// beside an empty element are among them. An HTTP/1.0 request's is ignored (RFC 9110 §15.2).
    /// </summary>
    public static bool IsExpectationFailed(string protocol, IReadOnlyList<string?> expect)
    {
        ArgumentNullException.ThrowIfNull(protocol);
        ArgumentNullException.ThrowIfNull(expect);

        if (string.Equals(protocol, "HTTP/1.0", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        var joined = string.Join(", ", expect.Select((line) =>
        {
            return line ?? "";
        }));
        var holdsMember = joined.Any((character) =>
        {
            return character != ',' && !HostsAndOrigins.FieldWhitespace.Contains(character);
        });

        return holdsMember && !HostsAndOrigins.IsAsciiEqual(joined.Trim(HostsAndOrigins.FieldWhitespace), "100-continue");
    }

    /// <summary>
    /// Whether a <c>Content-Length</c>'s value, one field line as it came, is a length spec 15.12
    /// counts: digits alone, at least one, with no sign and no space, whose number is 2⁶³ − 1 at
    /// most, read by value, its leading zeros counting for nothing (RFC 9110 §8.6).
    /// </summary>
    public static bool IsCountedLength(string? value)
    {
        if (string.IsNullOrEmpty(value) || !value.All(char.IsAsciiDigit))
        {
            return false;
        }

        return long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out _);
    }
}
