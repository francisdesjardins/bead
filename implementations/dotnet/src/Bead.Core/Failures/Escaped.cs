using System.Globalization;
using System.Text;

namespace Bead;

/// <summary>
/// A failure's detail as its exception's message writes it (spec 7.7), the TypeScript side's
/// <c>escapedOf</c>.
/// </summary>
public static class Escaped
{
    /// <summary>
    /// <paramref name="text"/> as a failure's message writes its detail (spec 7.7): <c>"</c> and
    /// <c>\</c> escaped, the controls JSON writes short written so, and C0, DEL, C1, U+2028, U+2029,
    /// U+202A to U+202E and U+2066 to U+2069 written <c>\u</c> and four lower-case hexadecimal
    /// digits. Between quotation marks, it reads back as a JSON string's body. A surrogate alone
    /// passes as it is, which a UTF-8 writer writes as U+FFFD.
    /// </summary>
    public static string Of(string text)
    {
        ArgumentNullException.ThrowIfNull(text);

        return WrittenOf(text, true);
    }

    // `text` with the characters spec 7.7 names written as their escapes, `"` and `\` among them where
    // `isBody` says the text is a JSON string's body
    internal static string WrittenOf(string text, bool isBody)
    {
        StringBuilder? escaped = null;
        var from = 0;

        // every escaped code point is in the BMP, so a UTF-16 unit is enough
        for (var index = 0; index < text.Length; index += 1)
        {
            var written = !isBody && text[index] is ('"' or '\\') ? null : WrittenOf(text[index]);

            if (written is null)
            {
                continue;
            }

            escaped ??= new StringBuilder(text.Length + 16);
            escaped.Append(text, from, index - from).Append(written);
            from = index + 1;
        }

        if (escaped is null)
        {
            return text;
        }

        return escaped.Append(text, from, text.Length - from).ToString();
    }

    // how a UTF-16 unit is written: none when as it is
    private static string? WrittenOf(char unit)
    {
        return unit switch
        {
            '\b' => "\\b",
            '\t' => "\\t",
            '\n' => "\\n",
            '\f' => "\\f",
            '\r' => "\\r",
            '"' => "\\\"",
            '\\' => "\\\\",
            _ when IsEscaped(unit) => $"\\u{((int)unit).ToString("x4", CultureInfo.InvariantCulture)}",
            _ => null,
        };
    }

    // whether a UTF-16 unit is written \u and four digits: C0, DEL, C1, the line and paragraph
    // separators and UAX #9's explicit formatting characters
    private static bool IsEscaped(char unit)
    {
        return unit <= 0x1F
            || unit is >= (char)0x7F and <= (char)0x9F
            || unit is >= (char)0x2028 and <= (char)0x202E
            || unit is >= (char)0x2066 and <= (char)0x2069;
    }
}
