using System.Text.Json;

namespace Bead.Transport.WebSockets;

/// <summary>The failure of a pull that would start a watch past those a point holds (debugging 14.10).</summary>
internal sealed class DebuggingFailure : IApplicationFailure
{
    private DebuggingFailure(ushort code)
    {
        Code = code;
    }

    /// <summary>TOO_MANY_WATCHES.</summary>
    public static DebuggingFailure TooManyWatches { get; } = new(1);

    /// <inheritdoc/>
    public ushort Code { get; }
}

/// <summary>
/// The debugging service's procedures (debugging 14.7; decision 0065): JSON both ways, each asking
/// for a session.
/// </summary>
internal sealed class DebuggingProcedures
{
    // constants

    private const ushort ServiceId = 0xffff;
    private const int ServiceRevision = 1;

    /// <summary>The protocol of what a pull gives: a change its readers would misread moves it.</summary>
    public const int Protocol = 1;

    private DebuggingProcedures()
    {
    }

    /// <summary>What a watch held since its last pull, with the sources of its point.</summary>
    public static RequestProcedure<DebuggingProcedures, JsonElement, JsonElement, DebuggingFailure> Pull { get; } = new(
        ProcedureOf(1, "pull"),
        BindingsOfJson());

    /// <summary>A source's exposition.</summary>
    public static RequestProcedure<DebuggingProcedures, JsonElement, JsonElement, NoFailure> Exposition { get; } = new(
        ProcedureOf(2, "exposition"),
        BindingsOfJson());

    /// <summary>Its procedures.</summary>
    public static IReadOnlyList<IServiceProcedure<DebuggingProcedures>> All { get; } = [Pull, Exposition];

    /// <summary>Its failures.</summary>
    public static FailureCatalogue Failures { get; } = new(ServiceId);

    private static Procedure ProcedureOf(ushort procedureId, string procedureName)
    {
        return new Procedure { ServiceId = ServiceId, ProcedureId = procedureId, ProcedureName = procedureName, ServiceRevision = ServiceRevision };
    }

    private static ProcedureBindings<JsonElement, JsonElement> BindingsOfJson()
    {
        return new ProcedureBindings<JsonElement, JsonElement>
        {
            Admission = AdmissionRule.Session,
            Request = PayloadCodecs.Json,
            Result = PayloadCodecs.Json,
        };
    }
}
