using System.Buffers;
using System.Text;

namespace Bead;

/// <summary>
/// How Kestrel decodes a request's <c>Connection</c> for a server of Bead's own: ASCII, or, for a line
/// that holds an octet no list of options does, a mark in its place, which the walk of the fields
/// refuses in a head (spec 15.12) and nothing reads in a trailer.
/// </summary>
internal sealed class ConnectionEncoding : Encoding
{
    // ! two options Kestrel knows stand behind the control character: ParseConnection writes a
    // Connection again as the one option it knows when its lines name exactly one, and whatever else
    // they hold goes with that
    private const string Mark = "\u0001, close, keep-alive";

    // HTAB, SP and visible ASCII
    private static readonly SearchValues<byte> Visible = SearchValues.Create(
        [(byte)'\t', .. Enumerable.Range(0x20, 0x7F - 0x20).Select((octet) =>
        {
            return (byte)octet;
        })]);

    /// <inheritdoc />
    public override int GetCharCount(byte[] bytes, int index, int count)
    {
        return IsVisible(bytes.AsSpan(index, count)) ? count : Mark.Length;
    }

    /// <inheritdoc />
    public override int GetChars(byte[] bytes, int byteIndex, int byteCount, char[] chars, int charIndex)
    {
        if (IsVisible(bytes.AsSpan(byteIndex, byteCount)))
        {
            return ASCII.GetChars(bytes, byteIndex, byteCount, chars, charIndex);
        }

        Mark.CopyTo(chars.AsSpan(charIndex));

        return Mark.Length;
    }

    /// <inheritdoc />
    public override int GetMaxCharCount(int byteCount)
    {
        return Math.Max(byteCount, Mark.Length);
    }

    /// <inheritdoc />
    public override int GetByteCount(char[] chars, int index, int count)
    {
        return ASCII.GetByteCount(chars, index, count);
    }

    /// <inheritdoc />
    public override int GetBytes(char[] chars, int charIndex, int charCount, byte[] bytes, int byteIndex)
    {
        return ASCII.GetBytes(chars, charIndex, charCount, bytes, byteIndex);
    }

    /// <inheritdoc />
    public override int GetMaxByteCount(int charCount)
    {
        return ASCII.GetMaxByteCount(charCount);
    }

    private static bool IsVisible(ReadOnlySpan<byte> octets)
    {
        return !octets.ContainsAnyExcept(Visible);
    }
}
