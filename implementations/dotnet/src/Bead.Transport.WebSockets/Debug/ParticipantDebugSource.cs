namespace Bead.Transport.WebSockets;

/// <summary>
/// A broker's participant as a source of a debugging point (debugging 14.2; decision 0065), listened
/// to only while a tool watches.
/// </summary>
public static class ParticipantDebugSource
{
    /// <summary>A broker's participant, as a source: its own events, and no exposition.</summary>
    public static DebugSource Of(BrokerParticipant participant, DebugSourceOptions options)
    {
        ArgumentNullException.ThrowIfNull(participant);
        ArgumentNullException.ThrowIfNull(options);

        return new DebugSource(DebugSide.Participant, options with { Exposition = null }, (listener) =>
        {
            void Heard(ParticipantDebugEvent heard)
            {
                listener(new ToldParticipant { At = participant.Clock.GetUtcNow(), Event = heard });
            }

            participant.Debug += Heard;

            return new Stop(() =>
            {
                participant.Debug -= Heard;
            });
        });
    }
}
