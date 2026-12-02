using System.Text.Json;

namespace Bead.Tests;

/// <summary>The diagnostic form of a key a key set supplies.</summary>
public sealed class CredentialsTests
{
    [Fact]
    public void Prints_a_key_set_key_s_algorithm_without_its_key_material()
    {
        var key = new JwtSetKey
        {
            Algorithm = JwtAlgorithm.Hs256,
            Jwk = JsonSerializer.SerializeToElement(new { kty = "oct", k = "private-key-material", kid = "private-key-id" }),
        };

        Assert.Equal("JwtSetKey { Algorithm = Hs256 }", key.ToString());
    }
}
