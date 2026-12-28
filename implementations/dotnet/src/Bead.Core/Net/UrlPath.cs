using System.Text;

namespace Bead;

/// <summary>
/// A transport's path as spec 15.40 writes its <c>pathname</c>: as the WHATWG URL Standard's
/// <c>pathname</c> setter writes a special URL's path, by its path start and path states, its
/// single-dot and double-dot segments and its path percent-encode set, held to RFC 3986 §3.3: the
/// <c>[</c>, <c>]</c>, <c>|</c> and <c>%</c> that opens no escape, which the setter keeps, are
/// percent-encoded too. A broker's request target is written by the same rule (spec 15.26). The
/// TypeScript and Rust sides port it by hand as well, and none calls its platform's setter.
/// </summary>
internal static class UrlPath
{
    // constants

    // the visible ASCII a path percent-encodes: the URL Standard's path percent-encode set, and [, ]
    // and |, which RFC 3986 §3.3 leaves out of a path
    private const string PathEncoded = " \"#<>?[]^`{|}";

    // the visible ASCII a broker's query percent-encodes: the special-query percent-encode set, and
    // what RFC 3986 §3.4 leaves out of a query
    private const string QueryEncoded = " \"#'<>[]^`{|}";

    private const string Hexadecimal = "0123456789ABCDEF";

    // helpers

    // "." or "%2e", in any ASCII case (URL Standard, "single-dot URL path segment")
    private static bool IsSingleDot(string segment)
    {
        return segment == "." || segment.Equals("%2e", StringComparison.OrdinalIgnoreCase);
    }

    // "..", ".%2e", "%2e." or "%2e%2e", in any ASCII case (URL Standard, "double-dot URL path
    // segment")
    private static bool IsDoubleDot(string segment)
    {
        return segment == ".."
            || segment.Equals(".%2e", StringComparison.OrdinalIgnoreCase)
            || segment.Equals("%2e.", StringComparison.OrdinalIgnoreCase)
            || segment.Equals("%2e%2e", StringComparison.OrdinalIgnoreCase);
    }

    // whether the % at index opens an escape: two hexadecimal digits follow it (RFC 3986 §2.1)
    private static bool IsEscapeAt(string text, int index)
    {
        return index + 2 < text.Length && text[index] == '%' && char.IsAsciiHexDigit(text[index + 1]) && char.IsAsciiHexDigit(text[index + 2]);
    }

    // the text with each % that opens no escape written %25
    private static string WithoutLonePercents(string text)
    {
        var written = new StringBuilder(text.Length);

        for (var index = 0; index < text.Length; index += 1)
        {
            written.Append(text[index] == '%' && !IsEscapeAt(text, index) ? "%25" : text[index]);
        }

        return written.ToString();
    }

    // the text with each code point of the set, or past ~, written as its UTF-8 octets, %XX in upper
    // case (RFC 3986 §2.1); a lone surrogate reads as U+FFFD, as Encoding.UTF8 writes it
    private static string EncodedOf(string text, string encoded)
    {
        var written = new StringBuilder(text.Length);
        Span<byte> octets = stackalloc byte[4];

        foreach (var rune in WithoutLonePercents(text).EnumerateRunes())
        {
            var isKept = rune.Value is > 0x1f and < 0x7f && !encoded.Contains((char)rune.Value, StringComparison.Ordinal);

            if (isKept)
            {
                written.Append((char)rune.Value);

                continue;
            }

            var count = rune.EncodeToUtf8(octets);

            foreach (var octet in octets[..count])
            {
                written.Append('%').Append(Hexadecimal[octet >> 4]).Append(Hexadecimal[octet & 0xf]);
            }
        }

        return written.ToString();
    }

    // the text without its ASCII tabs and newlines, as the URL Standard removes them first
    private static string WithoutTabsOrBreaks(string text)
    {
        return text
            .Replace("\t", "", StringComparison.Ordinal)
            .Replace("\n", "", StringComparison.Ordinal)
            .Replace("\r", "", StringComparison.Ordinal);
    }

    // definition

    /// <summary>The path <paramref name="text"/> writes (spec 15.40), a <c>%00</c> kept as given.</summary>
    public static string WrittenOf(string text)
    {
        ArgumentNullException.ThrowIfNull(text);

        var given = WithoutTabsOrBreaks(text);
        var rest = given.StartsWith('/') || given.StartsWith('\\') ? given[1..] : given;
        var segments = rest.Replace('\\', '/').Split('/');
        var kept = new List<string>(segments.Length);

        for (var index = 0; index < segments.Length; index += 1)
        {
            var segment = segments[index];
            var isLast = index == segments.Length - 1;

            if (IsDoubleDot(segment))
            {
                // ! a double-dot above the root is dropped, and a final one leaves the path ending in /
                if (kept.Count > 0)
                {
                    kept.RemoveAt(kept.Count - 1);
                }

                if (isLast)
                {
                    kept.Add("");
                }
            }
            else if (IsSingleDot(segment))
            {
                if (isLast)
                {
                    kept.Add("");
                }
            }
            else
            {
                kept.Add(EncodedOf(segment, PathEncoded));
            }
        }

        return $"/{string.Join('/', kept)}";
    }

    /// <summary>
    /// The path <paramref name="pathname"/> writes (spec 15.40): ASCII tabs and newlines removed, a
    /// first <c>/</c> or <c>\</c> taken as the path's start, every other <c>\</c> read as <c>/</c>,
    /// dot segments resolved, and whatever RFC 3986 §3.3 leaves out of a path percent-encoded, a
    /// <c>%</c> that opens no escape among it. An escape is kept as given. None when the written path
    /// holds <c>%00</c>, which no Bead server takes.
    /// </summary>
    public static string? PathnameOf(string pathname)
    {
        ArgumentNullException.ThrowIfNull(pathname);

        var written = WrittenOf(pathname);

        // * judged on the written path: no escape's two hex digits can take the % of a %00
        return written.Contains("%00", StringComparison.Ordinal) ? null : written;
    }

    /// <summary>
    /// The request target a broker's WebSocket <paramref name="url"/> writes (spec 15.26), the URL of
    /// the form its adapter judged: its path as <see cref="PathnameOf"/> writes one, <c>%00</c> among
    /// what it may hold, then its query, each in RFC 3986's grammar, its fragment left out.
    /// </summary>
    public static string BrokerTargetOf(string url)
    {
        ArgumentNullException.ThrowIfNull(url);

        var text = WithoutTabsOrBreaks(url);
        var end = text.Length;

        while (end > 0 && text[end - 1] <= ' ')
        {
            end -= 1;
        }

        var rest = text[(text.IndexOf("://", StringComparison.Ordinal) + 3)..end].Split('#', 2)[0];
        var query = rest.IndexOf('?', StringComparison.Ordinal);
        var named = query < 0 ? rest : rest[..query];
        var slash = named.IndexOf('/', StringComparison.Ordinal);
        var path = WrittenOf(slash < 0 ? "" : named[slash..]);

        return query < 0 ? path : $"{path}?{EncodedOf(rest[(query + 1)..], QueryEncoded)}";
    }

    /// <summary>
    /// What follows the authority in an absolute URL's text, its tabs and line breaks removed and its
    /// outer C0 controls and spaces set aside, as the URL Standard's basic URL parser does.
    /// </summary>
    public static string RestOf(string url)
    {
        ArgumentNullException.ThrowIfNull(url);

        var text = WithoutTabsOrBreaks(url);
        var start = 0;
        var end = text.Length;

        while (start < end && text[start] <= ' ')
        {
            start += 1;
        }

        while (end > start && text[end - 1] <= ' ')
        {
            end -= 1;
        }

        var given = text[start..end];
        // ! .NET takes `http:/\h` and `http:\/h` too: the two characters past the `:` are not always `//`
        var after = given[(given.IndexOf(':', StringComparison.Ordinal) + 3)..];
        var opens = after.IndexOfAny(['/', '?', '#']);

        return opens < 0 ? "" : after[opens..];
    }

    /// <summary>
    /// What refuses <paramref name="pathname"/> when its written path holds <c>%00</c> (spec 15.40),
    /// in the words every side writes, the <c>pathname</c> escaped as spec 7.7 escapes a detail.
    /// </summary>
    public static string PathnameRefusalOf(string pathname)
    {
        ArgumentNullException.ThrowIfNull(pathname);

        return $"the pathname \"{Escaped.Of(pathname)}\" writes a path that holds %00, which no Bead server takes";
    }
}
