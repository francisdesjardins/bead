namespace Bead;

/// <summary>An error as one line shows it, the TypeScript side's <c>errorLineOf</c>.</summary>
public static class ErrorLine
{
    /// <summary>
    /// The message of <paramref name="reason"/>, each character that would break its line or act on a
    /// terminal written as <see cref="Escaped.Of"/> writes it. <c>"</c> and <c>\</c> stay as they are, so
    /// a message whose text is escaped already, a failure's among them (spec 7.7), is given back as it is.
    /// </summary>
    /// <remarks>
    /// A line of its own: a log that puts it in a field, quoted or JSON, encodes it as that format asks, as
    /// it does any text, since a <c>"</c> in it closes a quoted field.
    /// </remarks>
    public static string Of(Exception reason)
    {
        ArgumentNullException.ThrowIfNull(reason);

        return Escaped.WrittenOf(reason.Message, false);
    }
}
