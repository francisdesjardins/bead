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
