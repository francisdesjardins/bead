using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;

namespace Bead.Transport.WebSockets;

/// <summary>
/// What a debugging point tells a tool of what its sources tell it (debugging 14.3 to 14.6; decision
/// 0065): each event, made a record of JSON's own values, no payload in it.
/// </summary>
internal static class DebugRecords
{
    // constants

    // the bytes of UTF-8 a record keeps of a detail, a message, a report and a topic (debugging 14.4)
    private const int MaximumTextBytes = 1_024;

    // helpers

    /// <summary>A text, each lone surrogate of it U+FFFD.</summary>
    public static string WellFormed(string text)
    {
        return CutTo(text, int.MaxValue);
    }

    // a text cut at so many bytes of UTF-8, back to the start of the character the cut fell in
    private static string CutTo(string text, int maximumBytes)
    {
        var kept = new StringBuilder();
        var bytes = 0;

        foreach (var rune in text.EnumerateRunes())
        {
            if (bytes + rune.Utf8SequenceLength > maximumBytes)
            {
                break;
            }

            bytes += rune.Utf8SequenceLength;
            kept.Append(rune);
        }

        return kept.ToString();
    }

    private static string? TextOf(string? text)
    {
        return text is null ? null : WellFormed(text);
    }

    private static bool? WhenTrue(bool flag)
    {
        return flag ? true : null;
    }

    private static string WordOf(DebugDirection direction)
    {
        return direction == DebugDirection.Rx ? "rx" : "tx";
    }

    private static string WordOf(DebugType type)
    {
        return type switch
        {
            DebugType.Command => "command",
            DebugType.Notification => "notification",
            DebugType.Request => "request",
            _ => throw new UnreachableException(),
        };
    }

    private static string? WordOf(ParcelVerdict? verdict)
    {
        return verdict switch
        {
            null => null,
            ParcelVerdict.Taken => "taken",
            ParcelVerdict.Copy => "copy",
            ParcelVerdict.Loss => "loss",
            ParcelVerdict.PairNotHeld => "pair-not-held",
            ParcelVerdict.Retained => "retained",
            ParcelVerdict.OffTopic => "off-topic",
            ParcelVerdict.NoParcel => "no-parcel",
            ParcelVerdict.DoesNotRead => "does-not-read",
            ParcelVerdict.Advisory => "advisory",
            _ => throw new UnreachableException(),
        };
    }

    private static JsonArray? ListOf<TValue>(IReadOnlyList<TValue>? values, Func<TValue, JsonNode?> valueOf)
    {
        return values is null ? null : new JsonArray([.. values.Select(valueOf)]);
    }

    // the members given, but those that have no value
    private static JsonObject RecordOf(params ReadOnlySpan<KeyValuePair<string, JsonNode?>> members)
    {
        var record = new JsonObject();

        foreach (var (name, value) in members)
        {
            if (value is not null)
            {
                record.Add(name, value);
            }
        }

        return record;
    }

    private static KeyValuePair<string, JsonNode?> Member(string name, JsonNode? value)
    {
        return new KeyValuePair<string, JsonNode?>(name, value);
    }

    // how a call this side made ended with no answer (debugging 9.6)
    private static string? OutcomeOf(Exception error)
    {
        return error switch
        {
            TimeoutException => "timeout",
            OperationCanceledException => "cancelled",
            DisconnectException => "closed",
            _ => null,
        };
    }

    private static JsonObject? ErrorOf(Exception? error, DebugDirection direction)
    {
        return error switch
        {
            null => null,
            FailureException { Failure: { } failure } => RecordOf(
                Member("code", failure.Code),
                Member("detail", failure.Detail.Length == 0 ? null : CutTo(failure.Detail, MaximumTextBytes)),
                Member("scope", (int)failure.Scope)),
            // a call answered ends with an answer, whatever error its resolver met on a call of its own
            _ => RecordOf(
                Member("message", CutTo(error.Message, MaximumTextBytes)),
                Member("outcome", direction == DebugDirection.Rx ? OutcomeOf(error) : null)),
        };
    }

    private static JsonNode? TimeoutOf(ResolvedRequestOptions? options)
    {
        if (options is null)
        {
            return null;
        }

        return options.Timeout == Timeout.InfiniteTimeSpan ? "never" : (long)options.Timeout.TotalMilliseconds;
    }

    private static JsonObject CallOf(ToldCall told)
    {
        var step = told.Event;

        return RecordOf(
            Member("callId", step.CallId),
            Member("closeOnTimeout", step.Options?.CloseOnTimeout),
            Member("connectionHandle", TextOf(step.ConnectionHandle)),
            Member("destinationId", step.Options?.DestinationId),
            Member("direction", WordOf(step.Direction)),
            Member("duration", (long?)step.Duration?.TotalMilliseconds),
            Member("error", ErrorOf(told.Error, step.Direction)),
            Member("procedureId", step.ProcedureId),
            Member("procedureName", TextOf(step.ProcedureName)),
            Member("serviceId", step.ServiceId),
            Member("serviceRevision", step.ServiceRevision),
            Member("startedAt", step.StartedAt.ToUnixTimeMilliseconds()),
            Member("timeout", TimeoutOf(step.Options)),
            Member("type", WordOf(step.Type)));
    }

    // a header's fields, each flag when it is true, its credential by its scheme's number alone
    private static JsonObject HeaderOf(IEnvelopeHeader header)
    {
        var callId = Member("callId", header.CallId);
        var kind = Member("kind", (int)header.Kind);

        return header switch
        {
            RequestHeader request => RecordOf(
                callId,
                Member("credentialScheme", (int?)request.Credential?.Scheme),
                Member("destinationId", request.DestinationId),
                kind,
                Member("opensSubscription", WhenTrue(request.OpensSubscription)),
                Member("paced", WhenTrue(request.Paced)),
                Member("procedureId", request.ProcedureId),
                Member("serviceId", request.ServiceId),
                Member("total", request.Total)),
            ResultHeader result => RecordOf(callId, Member("credentialScheme", (int?)result.Credential?.Scheme), kind, Member("total", result.Total)),
            FailureHeader failure => RecordOf(callId, Member("credentialScheme", (int?)failure.Credential?.Scheme), kind),
            ChunkHeader chunk => RecordOf(callId, Member("isLast", chunk.IsLast), kind, Member("offset", chunk.Offset)),
            CreditHeader credit => RecordOf(callId, Member("creditEnd", credit.CreditEnd), kind, Member("paced", WhenTrue(credit.Paced))),
            _ => RecordOf(callId, kind),
        };
    }

    private static JsonObject ParticipantOf(ToldParticipant told)
    {
        var heard = told.Event;

        return RecordOf(
            Member("answers", heard.Answers),
            Member("at", told.At.ToUnixTimeMilliseconds()),
            Member("awaited", heard.Awaited),
            Member("bound", heard.Bound),
            Member("bytes", heard.Bytes),
            Member("came", heard.Came),
            Member("carriedBytes", heard.CarriedBytes),
            Member("code", heard.Code),
            Member("connection", heard.Connection),
            Member("connectionHandle", TextOf(heard.ConnectionHandle)),
            Member("direction", TextOf(heard.Direction)),
            Member("ended", ListOf(heard.Ended, (ended) =>
            {
                return ended;
            })),
            Member("event", TextOf(heard.Event)),
            Member("flags", heard.Flags),
            Member("group", TextOf(heard.Group)),
            Member("hasCredential", heard.HasCredential),
            Member("id", TextOf(heard.Id)),
            Member("incarnation", TextOf(heard.Incarnation)),
            Member("isHeld", heard.IsHeld),
            Member("layout", heard.Layout),
            Member("more", heard.More),
            Member("name", TextOf(heard.Name)),
            Member("opener", TextOf(heard.Opener)),
            Member("parcelKind", TextOf(heard.Kind)),
            Member("report", heard.Report is null ? null : CutTo(heard.Report, MaximumTextBytes)),
            Member("secure", heard.Secure),
            Member("sequence", heard.Sequence),
            Member("state", TextOf(heard.State)),
            Member("status", heard.Status),
            Member("topic", heard.Topic is null ? null : ListOf(CutTo(string.Join('\0', heard.Topic), MaximumTextBytes).Split('\0'), (level) =>
            {
                return level;
            })),
            Member("verdict", WordOf(heard.Verdict)));
    }

    // definition

    /// <summary>What the source numbered <paramref name="source"/> told, as a record (debugging 14.3).</summary>
    public static JsonObject Of(int source, IDebugTold told)
    {
        var (kind, record) = told switch
        {
            ToldCall call => ("call", CallOf(call)),
            ToldEnvelope envelope => ("envelope", RecordOf(
                Member("at", envelope.At.ToUnixTimeMilliseconds()),
                Member("connectionHandle", TextOf(envelope.Envelope.ConnectionHandle)),
                Member("direction", WordOf(envelope.Direction)),
                Member("header", HeaderOf(envelope.Envelope.Header)))),
            ToldConnection connection => ("connection", RecordOf(
                Member("at", connection.At.ToUnixTimeMilliseconds()),
                Member("connectionHandle", TextOf(connection.ConnectionHandle)),
                Member("isOpen", connection.IsOpen))),
            ToldParticipant participant => ("participant", ParticipantOf(participant)),
            _ => throw new UnreachableException(),
        };

        record.Add("kind", kind);
        record.Add("source", source);

        return record;
    }
}
