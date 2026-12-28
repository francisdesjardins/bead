using Microsoft.AspNetCore.Connections;
using Microsoft.AspNetCore.Connections.Features;

namespace Bead;

/// <summary>
/// The silence of an HTTP/1.1 socket from its open to its first head, which spec 15.12 holds to a
/// headers timeout, where Kestrel holds it to its <c>KeepAliveTimeout</c>, as one kept past an answer.
/// </summary>
internal static class FirstHead
{
    /// <summary>
    /// Whether the first byte of <paramref name="connection"/>'s first head came within the timeout,
    /// on the platform's clock: what came is left for Kestrel to read, which times that head in full
    /// from there. An empty line begins no head (RFC 9112 §2.2) and is let go. False once the time
    /// passed, its server stopped or the socket failed: the connection is then to be let go.
    /// </summary>
    public static async Task<bool> HasBegun(ConnectionContext connection, (TimeProvider Platform, TimeSpan HeadersTimeout) timing)
    {
        // ! a server that stops waits for each connection to end, and asks this one alone to
        var stopping = connection.Features.Get<IConnectionLifetimeNotificationFeature>()?.ConnectionClosedRequested ?? CancellationToken.None;
        using var late = new CancellationTokenSource(timing.HeadersTimeout, timing.Platform);
        using var ending = CancellationTokenSource.CreateLinkedTokenSource(late.Token, stopping);
        var input = connection.Transport.Input;

        try
        {
            while (true)
            {
                var read = await input.ReadAsync(ending.Token);
                var isEmpty = true;

                foreach (var part in read.Buffer)
                {
                    isEmpty &= !part.Span.ContainsAnyExcept((byte)'\r', (byte)'\n');
                }

                if (!isEmpty || read.IsCompleted)
                {
                    input.AdvanceTo(read.Buffer.Start);

                    return true;
                }

                input.AdvanceTo(read.Buffer.End);
            }
        }
        catch (Exception exception) when (exception is OperationCanceledException or IOException)
        {
            return false;
        }
    }
}
