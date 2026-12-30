namespace Bead;

/// <summary>
/// The receiving listener's observation of its peer. A value can be sensitive and shared with
/// other callers.
/// </summary>
public abstract record CallerAddress
{
    // The observation has one of this type's two forms.
    private CallerAddress()
    {
    }

    /// <summary>An IP address selected by the listener's proxy policy (spec 15.12).</summary>
    /// <param name="Address">The IP address in the listener's canonical form.</param>
    public sealed record Ip(string Address) : CallerAddress;

    /// <summary>The remote participant named by the deployment's broker binding.</summary>
    /// <param name="Participant">The participant name under that broker's access controls.</param>
    /// <param name="Binding">The broker adapter's transport type.</param>
    public sealed record Broker(string Participant, string Binding) : CallerAddress;
}
