namespace Bead.Tests;

/// <summary><see cref="ClientAddress"/>'s text (spec 13.12, 15.15).</summary>
public sealed class ClientAddressTests
{
    [Fact]
    public void Tells_a_client_s_address_in_one_text_its_IP_or_its_participant_s_id()
    {
        Assert.Equal("2001:db8::5", new ClientAddress.Ip("2001:db8::5").Text);
        Assert.Equal("ada", new ClientAddress.Broker("ada", TransportTypes.Broker).Text);
    }
}
