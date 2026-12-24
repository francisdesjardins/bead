namespace Bead.Tests;

/// <summary><see cref="CredentialSource"/>.</summary>
public sealed class CredentialSourceTests
{
    [Fact]
    public void Takes_a_string_as_a_credential_source_and_a_missing_one_as_none()
    {
        string? missing = null;
        CredentialSource? given = "Bearer good";
        CredentialSource? empty = "";
        CredentialSource? none = missing;

        Assert.Equal(new CredentialSource("Bearer good"), given);
        Assert.Equal(("Bearer good", null), (given.Value, given.Provider));
        Assert.Equal("", empty.Value);
        Assert.Null(none);
    }
}
