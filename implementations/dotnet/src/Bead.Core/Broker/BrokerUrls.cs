namespace Bead;

/// <summary>
/// A broker adapter's URL (spec 15.26, 15.33): it holds no user information, since its id is its
/// user and its password its own. The text is read before any parser reads it, so that no parser's
/// leniency lets one through, over MQTT 5 as over AMQP 1.0.
/// </summary>
internal static class BrokerUrls
{
    /// <summary>The refusal of a URL that holds user information, which names nothing of it.</summary>
    public const string UserInformationRefusal = "a broker's URL holds no user information: its id is its user, and its password its own";

    /// <summary>
    /// Whether <paramref name="url"/> holds an <c>@</c> in either of two spans, its tabs and line
    /// breaks removed as the URL Standard removes them: the one after its first <c>:</c>, or the whole
    /// text where it holds none; and the one after its scheme (RFC 3986 §3.1), once its leading C0
    /// controls, spaces, U+00A0 and U+FEFF are set aside, or from the start of what is left where it
    /// opens with none, so that <c>//user@host</c> is read as a network-path reference (RFC 3986
    /// §4.2). Each span starts past the run of <c>/</c> and <c>\</c> that opens it and ends before the
    /// next <c>/</c>, <c>?</c> or <c>#</c>.
    /// </summary>
    public static bool HoldsUserInformation(string url)
    {
        var text = WithoutTabsOrBreaks(url);
        var colon = text.IndexOf(':', StringComparison.Ordinal);

        if (SpanHoldsAt(text, colon < 0 ? 0 : colon + 1))
        {
            return true;
        }

        // ! set aside by code point, never by TrimStart: each platform's trim sets aside its own set
        var start = 0;

        while (start < text.Length && IsLeading(text[start]))
        {
            start++;
        }

        return SpanHoldsAt(text, SchemeEndOf((text, start)) ?? start);
    }

    /// <summary>The text's scheme in ASCII lower case, or none (RFC 3986 §3.1).</summary>
    public static string? SchemeOf(string url)
    {
        var text = WithoutTabsOrBreaks(url);
        var start = 0;

        while (start < text.Length && IsLeading(text[start]))
        {
            start++;
        }

        return SchemeEndOf((text, start)) is { } end ? text[start..(end - 1)].ToLowerInvariant() : null;
    }

    /// <summary>Whether the URL's text has the form of spec 15.26, before a parser reads it.</summary>
    public static bool IsWellFormed(string url)
    {
        var text = WithoutTabsOrBreaks(url);
        var start = 0;
        var end = text.Length;

        while (start < end && text[start] <= ' ')
        {
            start++;
        }

        while (end > start && text[end - 1] <= ' ')
        {
            end--;
        }

        text = text[start..end];

        if (SchemeEndOf((text, 0)) is not { } scheme || text.Contains('\\', StringComparison.Ordinal) || !text[scheme..].StartsWith("//", StringComparison.Ordinal))
        {
            return false;
        }

        var authority = text[(scheme + 2)..];
        var after = authority.IndexOfAny(['/', '?', '#']);

        if (after >= 0)
        {
            authority = authority[..after];
        }

        if (authority.Length == 0)
        {
            return false;
        }

        string? port;

        if (authority.StartsWith('['))
        {
            var closing = authority.IndexOf(']', StringComparison.Ordinal);
            var suffix = authority[(closing + 1)..];

            if (closing < 0 || (suffix.Length > 0 && suffix[0] != ':'))
            {
                return false;
            }

            port = suffix.Length == 0 ? null : suffix[1..];
        }
        else
        {
            var colon = authority.LastIndexOf(':');

            port = colon < 0 ? null : authority[(colon + 1)..];
        }

        return string.IsNullOrEmpty(port) || (port.All(char.IsAsciiDigit) && ushort.TryParse(port, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var value) && value > 0);
    }

    /// <summary>The URL without user information, a query or a fragment, for printed options.</summary>
    public static string PrintableOf(Uri uri)
    {
        if (HoldsUserInformation(uri.OriginalString))
        {
            return "(holds user information)";
        }

        if (uri.IsAbsoluteUri)
        {
            return uri.GetComponents(UriComponents.SchemeAndServer | UriComponents.Path, UriFormat.UriEscaped);
        }

        var end = uri.OriginalString.IndexOfAny(['?', '#']);

        return end < 0 ? uri.OriginalString : uri.OriginalString[..end];
    }

    // the text without its tabs, line feeds and carriage returns, as the URL Standard removes them before it parses
    private static string WithoutTabsOrBreaks(string url)
    {
        return url.Replace("\t", string.Empty, StringComparison.Ordinal).Replace("\n", string.Empty, StringComparison.Ordinal).Replace("\r", string.Empty, StringComparison.Ordinal);
    }

    // the code points set aside before a scheme: U+0000 to U+0020, U+00A0 and U+FEFF, and those alone
    private static bool IsLeading(char point)
    {
        return point <= ' ' || point == '\u00A0' || point == '\uFEFF';
    }

    // where the scheme that opens the text at its start ends, past its ':'; none where it opens with none
    private static int? SchemeEndOf((string Text, int Start) at)
    {
        var (text, start) = at;
        if (start >= text.Length || !char.IsAsciiLetter(text[start]))
        {
            return null;
        }

        var index = start;

        while (index < text.Length && (char.IsAsciiLetterOrDigit(text[index]) || text[index] is '+' or '-' or '.'))
        {
            index++;
        }

        return index > start && index < text.Length && text[index] == ':' ? index + 1 : null;
    }

    // whether the span from start holds an '@': past the run of '/' and '\' that opens it, up to the next '/', '?' or '#'
    private static bool SpanHoldsAt(string text, int start)
    {
        var index = start;

        while (index < text.Length && text[index] is '/' or '\\')
        {
            index++;
        }

        for (; index < text.Length && text[index] is not ('/' or '?' or '#'); index++)
        {
            if (text[index] == '@')
            {
                return true;
            }
        }

        return false;
    }
}
