using System.Text;

namespace Bead;

/// <summary>
/// A transport's path as spec 15.40 writes its <c>pathname</c>: as the WHATWG URL Standard's
/// <c>pathname</c> setter writes a special URL's path, by its path start and path states, its
/// single-dot and double-dot segments and its path percent-encode set, but for <c>|</c>. That one
/// is written <c>%7C</c>, as a Chromium page's fetch and WebSocket write it, which
/// <c>docs/support.md</c> holds under "Leveled down". The TypeScript and Rust sides port the same
/// rule by hand, and none calls its platform's setter.
/// </summary>
internal static class UrlPath
{
    // constants

    // the visible ASCII of the path percent-encode set, and |, which every side writes %7C
    private const string Encoded = " \"#<>?^`{}|";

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

    // a segment with each code point of the set written as its UTF-8 octets, %XX in upper case
    // (RFC 3986 §2.1); a lone surrogate reads as U+FFFD, as Encoding.UTF8 writes it
    private static string EncodedOf(string segment)
    {
        var written = new StringBuilder(segment.Length);
        Span<byte> octets = stackalloc byte[4];

        foreach (var rune in segment.EnumerateRunes())
        {
            var isKept = rune.Value is > 0x1f and < 0x7f && !Encoded.Contains((char)rune.Value, StringComparison.Ordinal);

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

    // definition

    /// <summary>
    /// The path <paramref name="pathname"/> writes (spec 15.40): ASCII tabs and newlines removed, a
    /// first <c>/</c> or <c>\</c> taken as the path's start, every other <c>\</c> read as <c>/</c>,
    /// dot segments resolved, and the path percent-encode set and <c>|</c> percent-encoded. A
    /// <c>%</c> is kept as given. None when the written path holds <c>%00</c>, which no Bead server
    /// takes.
    /// </summary>
    public static string? PathnameOf(string pathname)
    {
        ArgumentNullException.ThrowIfNull(pathname);

        var given = pathname
            .Replace("\t", "", StringComparison.Ordinal)
            .Replace("\n", "", StringComparison.Ordinal)
            .Replace("\r", "", StringComparison.Ordinal);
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
                kept.Add(EncodedOf(segment));
            }
        }

        var written = $"/{string.Join('/', kept)}";

        // * judged on the written path: no escape's two hex digits can take the % of a %00
        return written.Contains("%00", StringComparison.Ordinal) ? null : written;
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
