namespace Bead.Transport.WebSockets;

/// <summary>
/// A server as a source of a debugging point (debugging 14.2; decision 0065), listened to only while
/// a tool watches.
/// </summary>
public static class ServerDebugSource
{
    /// <summary>A server, as a source: its calls, its envelopes and its connections.</summary>
    public static DebugSource Of(IBeadServer server, DebugSourceOptions options)
    {
        ArgumentNullException.ThrowIfNull(server);
        ArgumentNullException.ThrowIfNull(options);

        return new DebugSource(DebugSide.Server, options, (listener) =>
        {
            void Call(Exception? error, DebugEvent step)
            {
                listener(new ToldCall { Error = error, Event = step });
            }

            void Envelope(DebugDirection direction, TracedEnvelope envelope)
            {
                listener(new ToldEnvelope { At = server.Router.Clock.GetUtcNow(), Direction = direction, Envelope = envelope });
            }

            void Opened(string connectionHandle)
            {
                listener(new ToldConnection { At = server.Router.Clock.GetUtcNow(), ConnectionHandle = connectionHandle, IsOpen = true });
            }

            void Closed(bool wasClean, string connectionHandle)
            {
                listener(new ToldConnection { At = server.Router.Clock.GetUtcNow(), ConnectionHandle = connectionHandle, IsOpen = false });
            }

            server.Services.Debug += Call;
            server.Router.Debug += Envelope;
            server.Transport.Connection += Opened;
            server.Transport.Close += Closed;

            return new Stop(() =>
            {
                server.Services.Debug -= Call;
                server.Router.Debug -= Envelope;
                server.Transport.Connection -= Opened;
                server.Transport.Close -= Closed;
            });
        });
    }
}
