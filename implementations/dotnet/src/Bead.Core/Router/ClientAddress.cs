namespace Bead;

/// <summary>
/// A client's address, as a server's transport observed it. None, nothing is known of the client:
/// what screens by address refuses it. A later version may add a form. Either can be personal data,
/// in a log above all.
/// </summary>
public abstract record ClientAddress
{
    // of this type's own forms alone
    private ClientAddress()
    {
    }

    /// <summary>It in one text, which an access refused tells and an in-memory connection's handle says.</summary>
    internal abstract string Text { get; }

    /// <summary>The client's address of spec 15.12, which every client behind it shares.</summary>
    /// <param name="Address">A bare IP address. A value outside that grammar is an <see cref="ArgumentException"/>.</param>
    public sealed record Ip(string Address) : ClientAddress
    {
        /// <summary>The IP address in the one form of section 15.12.</summary>
        public string Address
        {
            get
            {
                return field;
            }

            init
            {
                field = ReadAddress(value);
            }
        } = ReadAddress(Address);

        private static string ReadAddress(string address)
        {
            ArgumentNullException.ThrowIfNull(address);

            return IpAddressText.Read(address) ?? throw new ArgumentException("a client's IP address must be a bare IP address", nameof(address));
        }

        internal override string Text
        {
            get
            {
                return Address;
            }
        }
    }

    /// <summary>
    /// The participant that opened the connection, its id its own only where its broker keeps each
    /// inbox to its participant (spec 15.31, 15.38).
    /// </summary>
    /// <param name="ParticipantId">The participant's id.</param>
    /// <param name="TransportType">Its adapter's type, as the connection's handle says it.</param>
    public sealed record Broker(string ParticipantId, string TransportType) : ClientAddress
    {
        internal override string Text
        {
            get
            {
                return ParticipantId;
            }
        }
    }
}
