namespace Bead;

/// <summary>
/// What a part of a program reports. <see cref="Line"/> is the whole of it, for a console; the other
/// members are what a structured log takes apart.
/// </summary>
public sealed record Report
{
    /// <summary>
    /// The report on one line, as <see cref="ErrorLine.Of"/> writes one: after the connection's handle
    /// or <c>no connection</c> for a server's, after its part's name for any other's; <c>refused</c>,
    /// the status and the mark for a refusal.
    /// </summary>
    public required string Line { get; init; }

    /// <summary>The part that reports: <c>server</c>, or the name <see cref="Reporter.Of"/> was given.</summary>
    public required string Part { get; init; }

    /// <summary>What went wrong, none for a refusal.</summary>
    public Exception? Error { get; init; }

    /// <summary>The connection a server's error names, where it names one.</summary>
    public string? ConnectionHandle { get; init; }

    /// <summary>The request a server's transport refused, for a refusal alone.</summary>
    public TransportServerRefusal? Refusal { get; init; }
}

/// <summary>
/// Gives one function what a program's parts report, a record each (decision 0058), the TypeScript
/// side's <c>reporterOf</c> and <c>attachReporter</c>. The function is a listener as any other: called,
/// never waited for, so an <c>async</c> lambda given for one is <c>async void</c>, and an exception it
/// lets out ends the process.
/// </summary>
public static class Reporter
{
    /// <summary>
    /// A listener of <c>Error</c> that gives <paramref name="report"/> each error of
    /// <paramref name="part"/>: a client's router's and its transport's, a gateway's, a broker
    /// participant's. What <paramref name="report"/> throws is dropped, as what any listener of
    /// <c>Error</c> throws is (spec 9.0, 15.1).
    /// </summary>
    public static Action<Exception> Of(string part, Action<Report> report)
    {
        ArgumentNullException.ThrowIfNull(part);
        ArgumentNullException.ThrowIfNull(report);

        return (reason) =>
        {
            report(new Report { Line = $"{part}: {ErrorLine.Of(reason)}", Part = part, Error = reason });
        };
    }

    /// <summary>
    /// Gives <paramref name="report"/> what <paramref name="server"/> reports, from now on: its router's
    /// errors, its transport's, and each request its transport refused. What <paramref name="report"/>
    /// throws on a refusal comes back to it once, as an error of no connection, as what any listener of
    /// <see cref="IServerTransport.Refusal"/> throws does (spec 15.1).
    /// </summary>
    public static void Attach(IBeadServer server, Action<Report> report)
    {
        ArgumentNullException.ThrowIfNull(server);
        ArgumentNullException.ThrowIfNull(report);

        void OnError(Exception reason, string? connectionHandle)
        {
            report(new Report
            {
                Line = $"{connectionHandle ?? "no connection"}: {ErrorLine.Of(reason)}",
                Part = "server",
                Error = reason,
                ConnectionHandle = connectionHandle,
            });
        }

        server.Router.Error += OnError;
        server.Transport.Error += OnError;
        server.Transport.Refusal += (refusal) =>
        {
            report(new Report { Line = $"refused {refusal.Status} {refusal.Reason}", Part = "server", Refusal = refusal });
        };
    }
}
