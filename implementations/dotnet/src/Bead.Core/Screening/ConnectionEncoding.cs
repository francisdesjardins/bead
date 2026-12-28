using System.Buffers;
using System.Text;

namespace Bead;

/// <summary>
/// How Kestrel decodes a request's <c>Connection</c> for a server of Bead's own: ASCII, or, for a line
/// that holds an octet no list of options does, a mark in its place, which the walk of the fields
/// refuses in a head (spec 15.12) and nothing reads in a trailer. A line that holds a NUL is given as
/// one, which Kestrel refuses itself in both.
/// </summary>
internal sealed class ConnectionEncoding : Encoding
{
    // ! two options Kestrel knows stand behind the control character: ParseConnection writes a
    // Connection again as the one option it knows when its lines name exactly one, and whatever else
    // they hold goes with that
    private const string Mark = "\u0001, close, keep-alive";

    // ! never the mark for a NUL: no walk reads a trailer, where the mark would be taken (spec 15.12)
    private const string Null = "\0";

    // HTAB, SP and visible ASCII
    private static readonly SearchValues<byte> Visible = SearchValues.Create(
        [(byte)'\t', .. Enumerable.Range(0x20, 0x7F - 0x20).Select((octet) =>
        {
            return (byte)octet;
        })]);

    /// <inheritdoc />
    public override int GetCharCount(byte[] bytes, int index, int count)
    {
        var octets = bytes.AsSpan(index, count);

        return IsVisible(octets) ? count : MarkOf(octets).Length;
    }

    /// <inheritdoc />
    public override int GetChars(byte[] bytes, int byteIndex, int byteCount, char[] chars, int charIndex)
    {
        if (IsVisible(bytes.AsSpan(byteIndex, byteCount)))
        {
            return ASCII.GetChars(bytes, byteIndex, byteCount, chars, charIndex);
        }

        var mark = MarkOf(bytes.AsSpan(byteIndex, byteCount));

        mark.CopyTo(chars.AsSpan(charIndex));

        return mark.Length;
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

    private static string MarkOf(ReadOnlySpan<byte> octets)
    {
        return octets.Contains((byte)0) ? Null : Mark;
    }

    private static bool IsVisible(ReadOnlySpan<byte> octets)
    {
        return !octets.ContainsAnyExcept(Visible);
    }
}
