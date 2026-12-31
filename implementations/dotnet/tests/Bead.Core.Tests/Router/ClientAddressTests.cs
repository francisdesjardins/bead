namespace Bead.Tests;

/// <summary><see cref="ClientAddress"/>'s text (spec 13.12, 15.15).</summary>
public sealed class ClientAddressTests
{
    [Fact]
    public void Tells_a_client_s_address_in_one_text_its_IP_or_its_participant_s_id()
    {
        Assert.Equal("2001:db8::5", new ClientAddress.Ip("2001:db8::5").Text);
        Assert.Equal("2001:db8::4:0:0:5", new ClientAddress.Ip("2001:0DB8:0:0:4:0:0:5").Address);
        Assert.Equal("::c000:207", new ClientAddress.Ip("::192.0.2.7").Address);
        Assert.Equal("192.0.2.7", new ClientAddress.Ip("::ffff:192.0.2.7").Address);
        Assert.Equal("192.0.2.7", new ClientAddress.Ip("0:0:0:0:0:FFFF:C000:0207").Address);
        var ip = new ClientAddress.Ip("192.0.2.7");
        Assert.Equal(ip, ip with { Address = "::ffff:c000:207" });

        foreach (var address in new[] { "example.test", "127.1", "[::1]", "fe80::1%3", "::1\n" })
        {
            Assert.Throws<ArgumentException>(() =>
            {
                _ = new ClientAddress.Ip(address);
            });
            Assert.Throws<ArgumentException>(() =>
            {
                _ = ip with { Address = address };
            });
        }

        Assert.Equal("ada", new ClientAddress.Broker("ada", TransportTypes.Broker).Text);
    }
}
