using System.Diagnostics;
using System.Diagnostics.CodeAnalysis;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Bead.Transport.WebSockets;

/// <summary>
/// The service a debugging point offers (debugging 14.7, 14.8; decision 0065), on whichever server
/// it is given: what answers it, its watches on the clock given.
/// </summary>
internal sealed class DebuggingService
{
    private readonly DebugSources _sources;
    private readonly DebugWatches _watches;

    /// <summary>The service of <paramref name="sources"/>; its server is offered by who made it.</summary>
    public DebuggingService(DebugSources sources, TimeProvider clock)
    {
        _sources = sources;
        _watches = new DebugWatches(sources, clock);
        Server = new ServiceServer<DebuggingProcedures>(DebuggingProcedures.All);
        Server.On(DebuggingProcedures.Pull, (request, response) =>
        {
            return _watches.Pull(request.ConnectionHandle) is { } pulled
                ? response.Answer(ElementOf(ResultOf(pulled)))
                : response.Fail(DebuggingFailure.TooManyWatches);
        });
        Server.On(DebuggingProcedures.Exposition, (request, response) =>
        {
            return response.Answer(ElementOf(new JsonObject { ["text"] = ExpositionOf(request.Payload) }));
        });
    }

    /// <summary>What answers it, offered once.</summary>
    public ServiceServer<DebuggingProcedures> Server { get; }

    /// <summary>Lets go of what a connection that closed was reading.</summary>
    public void Closed(string connectionHandle)
    {
        _watches.End(connectionHandle);
    }

    private static JsonElement ElementOf(JsonObject value)
    {
        return JsonSerializer.SerializeToElement(value);
    }

    private static string WordOf(DebugSide side)
    {
        return side switch
        {
            DebugSide.Client => "client",
            DebugSide.Participant => "participant",
            DebugSide.Server => "server",
            _ => throw new UnreachableException(),
        };
    }

    private JsonObject ResultOf(PulledRecords pulled)
    {
        return new JsonObject
        {
            ["dropped"] = pulled.Dropped,
            ["protocol"] = DebuggingProcedures.Protocol,
            ["records"] = new JsonArray([.. pulled.Records]),
            ["sources"] = new JsonArray([.. _sources.List().Select((registered) =>
            {
                return new JsonObject
                {
                    ["id"] = registered.Id,
                    ["name"] = DebugRecords.WellFormed(registered.Source.Name),
                    ["side"] = WordOf(registered.Source.Side),
                };
            })]),
            ["watch"] = pulled.Watch,
        };
    }

    // the text a source gives as its metrics; none for one that has none, or whose own throws
    [SuppressMessage(
        "Design",
        "CA1031:Do not catch general exception types",
        Justification = "an exposition an application's function throws for is answered as none (debugging 14.8)")]
    private string? ExpositionOf(JsonElement asked)
    {
        if (asked.ValueKind != JsonValueKind.Object || !asked.TryGetProperty("source", out var source) || source.ValueKind != JsonValueKind.Number || !source.TryGetInt32(out var id))
        {
            return null;
        }

        var found = _sources.List().FirstOrDefault((registered) =>
        {
            return registered.Id == id;
        });

        try
        {
            return found?.Source.Exposition() is { } text ? DebugRecords.WellFormed(text) : null;
        }
        catch (Exception)
        {
            return null;
        }
    }
}
