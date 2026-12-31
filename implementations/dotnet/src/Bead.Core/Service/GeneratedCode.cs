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
    /// 0037): <c>Bead.Transcoding</c>'s <c>HttpRoute</c>, <c>HttpRouteTemplate</c> and
    /// <c>HttpPayload</c>, which a gateway reads its routes and its messages' JSON by. A route table
    /// calls no codec.
    /// </summary>
    public const bool SupportsVersion5 = true;

    /// <summary>
    /// The runtime carries a server transport's option <c>Procedures</c>, the addresses it takes,
    /// which a generated <c>BeadServed.cs</c> gives each transport of a server, by the key
    /// <c>beadc.yaml</c> names it (decision 0048).
    /// </summary>
    public const bool SupportsVersion8 = true;

    /// <summary>
    /// The runtime carries what a generated service file needs, and a generated
    /// <c>BeadWiring.cs</c>, which names <see cref="SupportsVersion14"/>, a later contract: the
    /// service layer, its descriptors, its catalogue and its codecs, its options typed by the
    /// service; <c>Bead.Protobuf</c>'s <c>ProtoCodecs</c>, which holds spec 17.9 whole (decisions
    /// 0028 and 0042), and what a generated validator is made of, <c>Validators</c>,
    /// <c>IViolationSink</c>, <c>ViolationRule</c>, <c>PatternTable</c> and <c>Pattern</c> (decision
    /// 0035); a call in one, <see cref="Request{TRequest, TResponse}"/> and
    /// <see cref="Command{TRequest, TResponse}"/>, its options second; a service's server with no
    /// session type, which names its connections by <see cref="Recipients"/>,
    /// <see cref="ServiceConnection{TCommands, TNotifiers}"/> and
    /// <see cref="ServiceConnections{TNotifiers}"/>; and, for a wiring, the transports,
    /// <see cref="JoinedTransportServer"/> among them, their options, a client whose dispose
    /// disposes its transport once its router's own dispose ran, and
    /// <see cref="IBeadServer{TData}"/>, which each service of the wiring is given to make its
    /// resolvers' dependencies of.
    /// </summary>
    public const bool SupportsVersion11 = true;

    /// <summary>
    /// The runtime connects a client through its own transport, by
    /// <see cref="IClient{TTransport}"/> and <see cref="ClientExtensions"/>, as a generated
    /// <c>BeadWiring.cs</c> does (decisions 0018 and 0059).
    /// </summary>
    public const bool SupportsVersion12 = true;

    /// <summary>
    /// The runtime carries what a generated service file needs where a procedure it writes holds an
    /// admission of several rules: all of <see cref="SupportsVersion11"/>, and
    /// <see cref="AdmissionRule.AllOf"/> with its <see cref="ListedAdmissionRule"/>.
    /// </summary>
    public const bool SupportsVersion13 = true;

    /// <summary>
    /// The runtime carries what a generated <c>BeadWiring.cs</c> needs beyond the contract 12:
    /// <see cref="Reporter"/>, which gives the wiring's <c>Report</c> what each of its parts reports
    /// (decision 0058).
    /// </summary>
    public const bool SupportsVersion14 = true;

    /// <summary>
    /// The runtime carries what a route table needs where it gives a failure an HTTP status: all of
    /// <see cref="SupportsVersion5"/>, and <c>Bead.Transcoding</c>'s
    /// <c>HttpRoute.FailureStatuses</c> (transcoding 7.8). A route table that gives none keeps to 5.
    /// </summary>
    public const bool SupportsVersion15 = true;
}
