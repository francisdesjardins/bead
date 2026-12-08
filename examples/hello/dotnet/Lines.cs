using Bead;

namespace Hello;

/// <summary>
/// What a line of the client's or the server's shows of an error, which the TypeScript and Rust
/// halves show alike (spec 7.7).
/// </summary>
internal static class Lines
{
    /// <summary>
    /// An error's line: a failure's message as the library wrote it, escaped already; any other
    /// escaped.
    /// </summary>
    public static string Of(Exception reason)
    {
        return reason is FailureException ? reason.Message : Escaped.Of(reason.Message);
    }
}
