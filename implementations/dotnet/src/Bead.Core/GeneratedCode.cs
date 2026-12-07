namespace Bead;

/// <summary>
/// The contract between generated code and this runtime, a counter from 1: a generated file names
/// the highest it needs, as a constant of its own, so a runtime too old for it fails its build. The
/// counter moves only when generated code needs something the runtime did not have. Before 1.0.0,
/// an older constant goes once the code that names it no longer conforms through this runtime; from
/// 1.0.0 it stays for the whole major. It names no release.
/// </summary>
public static class GeneratedCode
{
    /// <summary>
    /// The runtime carries what the route table of an output with a <c>gateway</c> names (decision
    /// 0037), beside the contract 6: <c>Bead.Transcoding</c>'s <c>HttpRoute</c>,
    /// <c>HttpRouteTemplate</c> and <c>HttpPayload</c>, which a gateway reads its routes and its
    /// messages' JSON by. A route table calls no codec.
    /// </summary>
    public const bool SupportsVersion5 = true;

    /// <summary>
    /// The runtime carries the service layer, its descriptors, its catalogue and its codecs, its
    /// options typed by the service, a client side's Bead client apart from them; the runtime codec
    /// of a <c>proto</c> message, <c>Bead.Protobuf</c>'s <c>ProtoCodecs</c>, which a generated
    /// binding names and which holds spec 17.9 whole: its records checked, <c>ProtoRecords</c>
    /// (decision 0028), its bound, a closed enum's undeclared number dropped (17.9.8), and a
    /// message that leaves a required field unset refused both ways by its required walk (17.9.7,
    /// decision 0042); and the payload rules a generated file's validators judge a request by
    /// (decision 0035): a descriptor's <c>Validate</c> a <see cref="RequestValidator{TRequest}"/>,
    /// and <c>Bead.Protobuf</c>'s <c>Validators</c>, <c>IViolationSink</c>, <c>ViolationRule</c>,
    /// <c>PatternTable</c> and <c>Pattern</c>.
    /// </summary>
    public const bool SupportsVersion6 = true;

    /// <summary>
    /// The runtime carries <see cref="BoundCommand{TResponse}"/> and <see cref="CommandOptions"/>,
    /// which a server class's commands are typed by, and <see cref="Notifier{TNotification}"/>,
    /// which its notifiers are, beside the contract 6: a command's options a record of their own,
    /// its connection required, and a notifier's optional.
    /// </summary>
    public const bool SupportsVersion7 = true;

    /// <summary>
    /// The runtime carries a server transport's option <c>Procedures</c>, the addresses it takes,
    /// which a generated <c>BeadServed.cs</c> gives each transport of a server, by the key
    /// <c>beadc.yaml</c> names it (decision 0048), beside the contract 7.
    /// </summary>
    public const bool SupportsVersion8 = true;

    /// <summary>
    /// Beside the contract 8, the runtime carries the factories and option types a generated
    /// <c>BeadWiring.cs</c> calls.
    /// </summary>
    public const bool SupportsVersion9 = true;

    /// <summary>
    /// Beside the contract 9, a client's dispose disposes its transport once its router's own
    /// dispose ran.
    /// </summary>
    public const bool SupportsVersion10 = true;
}
