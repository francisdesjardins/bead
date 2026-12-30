using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Bead.Tests;

namespace Bead.Transport.WebSockets.Tests;

/// <summary>
/// Bead's debug records, <c>spec/debug-records.json</c>, played against the C# side's writer: the
/// JSON a debugging point gives of each event, byte for byte. The other sides play the same file.
/// </summary>
public sealed class DebugRecordsTests
{
    // constants

    private static readonly JsonElement Root = Load();

    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);

    private static readonly Dictionary<string, ParcelVerdict> Verdicts = new(StringComparer.Ordinal)
    {
        ["taken"] = ParcelVerdict.Taken,
        ["copy"] = ParcelVerdict.Copy,
        ["loss"] = ParcelVerdict.Loss,
        ["pair-not-held"] = ParcelVerdict.PairNotHeld,
        ["retained"] = ParcelVerdict.Retained,
        ["off-topic"] = ParcelVerdict.OffTopic,
        ["no-parcel"] = ParcelVerdict.NoParcel,
        ["does-not-read"] = ParcelVerdict.DoesNotRead,
        ["advisory"] = ParcelVerdict.Advisory,
    };

    private static readonly DebugEvent Step = new()
    {
        CallId = 1,
        ConnectionHandle = "server",
        Direction = DebugDirection.Rx,
        ProcedureId = 1,
        ProcedureName = "echo",
        ServiceId = 1,
        ServiceRevision = 1,
        StartedAt = DateTimeOffset.UnixEpoch,
        Type = DebugType.Request,
    };

    // helpers

    private static JsonElement Load()
    {
        using var document = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "debug-records.json")));

        return document.RootElement.Clone();
    }

    private static string TextOf(JsonElement value)
    {
        return value.GetString() ?? throw new FormatException("a text of the file is null");
    }

    private static JsonElement? MemberOf(JsonElement value, string name)
    {
        return value.TryGetProperty(name, out var member) ? member : null;
    }

    private static DateTimeOffset TimeOf(JsonElement value)
    {
        return DateTimeOffset.FromUnixTimeMilliseconds(value.GetInt64());
    }

    private static DebugDirection DirectionOf(JsonElement fixture)
    {
        return TextOf(fixture.GetProperty("direction")) == "rx" ? DebugDirection.Rx : DebugDirection.Tx;
    }

    private static Exception? ErrorOf(JsonElement fixture)
    {
        if (MemberOf(fixture, "failure") is { } failure)
        {
            return new FailureException(
                new Failure
                {
                    Code = failure.GetProperty("code").GetUInt16(),
                    Detail = TextOf(failure.GetProperty("detail")),
                    Scope = (FailureScope)failure.GetProperty("scope").GetInt32(),
                },
                default);
        }

        if (MemberOf(fixture, "message") is not { } message)
        {
            return null;
        }

        return MemberOf(fixture, "outcome")?.GetString() switch
        {
            "cancelled" => new OperationCanceledException(TextOf(message)),
            "closed" => new DisconnectException(TextOf(message)),
            "timeout" => new TimeoutException(TextOf(message)),
            _ => new InvalidOperationException(TextOf(message)),
        };
    }

    private static ResolvedRequestOptions? OptionsOf(JsonElement fixture)
    {
        if (MemberOf(fixture, "options") is not { } options)
        {
            return null;
        }

        var timeout = options.GetProperty("timeout");

        return new ResolvedRequestOptions
        {
            CloseOnTimeout = MemberOf(options, "closeOnTimeout")?.GetBoolean(),
            DestinationId = MemberOf(options, "destinationId")?.GetUInt32(),
            Timeout = timeout.ValueKind == JsonValueKind.String ? Timeout.InfiniteTimeSpan : TimeSpan.FromMilliseconds(timeout.GetInt64()),
        };
    }

    private static ToldCall CallOf(JsonElement fixture)
    {
        return new ToldCall
        {
            Error = ErrorOf(fixture),
            Event = new DebugEvent
            {
                CallId = MemberOf(fixture, "callId")?.GetUInt32(),
                ConnectionHandle = MemberOf(fixture, "connectionHandle")?.GetString(),
                Direction = DirectionOf(fixture),
                Duration = MemberOf(fixture, "duration") is { } duration ? TimeSpan.FromMilliseconds(duration.GetInt64()) : null,
                Options = OptionsOf(fixture),
                ProcedureId = fixture.GetProperty("procedureId").GetUInt16(),
                ProcedureName = TextOf(fixture.GetProperty("procedureName")),
                Rx = MemberOf(fixture, "rx")?.GetString(),
                ServiceId = fixture.GetProperty("serviceId").GetUInt16(),
                ServiceRevision = fixture.GetProperty("serviceRevision").GetInt32(),
                StartedAt = TimeOf(fixture.GetProperty("startedAt")),
                Tx = MemberOf(fixture, "tx")?.GetString(),
                Type = TextOf(fixture.GetProperty("type")) switch
                {
                    "command" => DebugType.Command,
                    "notification" => DebugType.Notification,
                    _ => DebugType.Request,
                },
            },
        };
    }

    // an envelope's own bytes, read as this side's codec reads them and redacted as its router does
    private static ToldEnvelope EnvelopeOf(JsonElement fixture)
    {
        var read = EnvelopeCodec.ReadHeader(Vectors.FromHexadecimal(TextOf(fixture.GetProperty("bytes"))), RouterSide.Client)
            ?? throw new FormatException("the entry is no header");

        return new ToldEnvelope
        {
            At = TimeOf(fixture.GetProperty("at")),
            Direction = DirectionOf(fixture),
            Envelope = new TracedEnvelope(TextOf(fixture.GetProperty("connectionHandle")), RouterCore.Redact(read.Header)),
        };
    }

    private static ToldParticipant ParticipantOf(JsonElement fixture)
    {
        var fields = JsonNode.Parse(fixture.GetRawText())?.AsObject() ?? throw new FormatException("the entry is no object");
        var verdict = fields["verdict"]?.GetValue<string>();
        var parcelKind = fields["parcelKind"]?.GetValue<string>();

        foreach (var name in new[] { "at", "kind", "parcelKind", "source", "verdict" })
        {
            fields.Remove(name);
        }

        fields["kind"] = parcelKind;

        var heard = fields.Deserialize<ParticipantDebugEvent>(Web)
            ?? throw new FormatException("the entry is no event");

        return new ToldParticipant
        {
            At = TimeOf(fixture.GetProperty("at")),
            Event = heard with { Verdict = verdict is null ? null : Verdicts[verdict] },
        };
    }

    // what a source would tell of an event of the file
    private static IDebugTold ToldOf(JsonElement fixture)
    {
        return TextOf(fixture.GetProperty("kind")) switch
        {
            "call" => CallOf(fixture),
            "envelope" => EnvelopeOf(fixture),
            "connection" => new ToldConnection
            {
                At = TimeOf(fixture.GetProperty("at")),
                ConnectionHandle = TextOf(fixture.GetProperty("connectionHandle")),
                IsOpen = fixture.GetProperty("isOpen").GetBoolean(),
            },
            _ => ParticipantOf(fixture),
        };
    }

    private static string WrittenOf(int source, IDebugTold told)
    {
        var record = JsonSerializer.SerializeToElement(DebugRecords.Of(source, told));

        return Encoding.UTF8.GetString(PayloadCodecs.Json.Encode(record).Span);
    }

    // definition

    /// <summary>The names of every record.</summary>
    public static TheoryData<string> Records { get; } = new(Root.GetProperty("records").EnumerateArray().Select((entry) =>
    {
        return TextOf(entry.GetProperty("name"));
    }));

    [Theory]
    [MemberData(nameof(Records))]
    public void Writes_each_event_of_the_file_as_its_record_byte_for_byte(string name)
    {
        var entry = Root.GetProperty("records").EnumerateArray().Single((each) =>
        {
            return TextOf(each.GetProperty("name")) == name;
        });
        var fixture = entry.GetProperty("event");

        Assert.Equal(TextOf(entry.GetProperty("record")), WrittenOf(fixture.GetProperty("source").GetInt32(), ToldOf(fixture)));
    }

    // debugging 14.4
    [Fact]
    public void A_lone_surrogate_in_a_record_is_written_U_FFFD_in_a_name_as_in_an_error()
    {
        var record = DebugRecords.Of(1, new ToldCall
        {
            Error = new InvalidOperationException("half \ud83d"),
            Event = Step with { ProcedureName = "\udc00" },
        });

        Assert.Equal("half \ufffd", record["error"]?["message"]?.GetValue<string>());
        Assert.Equal("\ufffd", record["procedureName"]?.GetValue<string>());
    }
}
