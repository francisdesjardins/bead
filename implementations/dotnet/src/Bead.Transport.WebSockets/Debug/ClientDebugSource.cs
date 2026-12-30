namespace Bead.Transport.WebSockets;

/// <summary>
/// A client as a source of a debugging point (debugging 14.2; decision 0065), listened to only while
/// a tool watches.
/// </summary>
public static class ClientDebugSource
{
    /// <summary>A client, as a source: its calls, its envelopes and its connection's end.</summary>
    public static DebugSource Of<TTransport>(IClient<TTransport> client, DebugSourceOptions options)
        where TTransport : IClientTransport
    {
        ArgumentNullException.ThrowIfNull(client);
        ArgumentNullException.ThrowIfNull(options);

        // its events as its router hears them, its reconnections among them
        IRouterClientTransport transport = client.Transport;

        return new DebugSource(DebugSide.Client, options, (listener) =>
        {
            void Call(Exception? error, DebugEvent step)
            {
                listener(new ToldCall { Error = error, Event = step });
            }

            void Envelope(DebugDirection direction, TracedEnvelope envelope)
            {
                listener(new ToldEnvelope { At = client.Router.Clock.GetUtcNow(), Direction = direction, Envelope = envelope });
            }

            void Replaced()
            {
                listener(new ToldConnection
                {
                    At = client.Router.Clock.GetUtcNow(),
                    ConnectionHandle = RouterClient.ServerConnectionHandle,
                    IsOpen = false,
                });
            }

            void Closed(bool wasClean, bool wasDropped)
            {
                Replaced();
            }

            client.Services.Debug += Call;
            client.Router.Debug += Envelope;
            transport.Close += Closed;
            transport.Reconnect += Replaced;

            return new Stop(() =>
            {
                client.Services.Debug -= Call;
                client.Router.Debug -= Envelope;
                transport.Close -= Closed;
                transport.Reconnect -= Replaced;
            });
        });
    }
}
